import { config } from "@/config"
import { COUNTED_VOTE_PREDICATE, NOW_EPOCH, inConsensus } from "@/db/predicates"
import type { D1Compat } from "@/infra/database"
import type { Env } from "@/types"

const { earlyVoters, minNet, minConfirmers, maxRefreshPasses } = config.standing

const rankedVotes = (
	lyricFilter: string
) => `SELECT v.user_id, v.lyrics_id, v.vote, v.first_cast_at,
		ROW_NUMBER() OVER (PARTITION BY v.lyrics_id ORDER BY v.first_cast_at, v.user_id) AS early_rank
	FROM votes v
	JOIN users u ON u.id = v.user_id
	WHERE v.is_self_vote = 0 AND ${COUNTED_VOTE_PREDICATE} AND ${lyricFilter}`

const COUNCIL = "SELECT user_id FROM committee_members"
const HAS_STANDING = `(u.standing_at IS NOT NULL OR u.id IN (${COUNCIL}))`

const verdict = `CASE
	WHEN vl.committee_approved_at IS NOT NULL THEN 1
	WHEN ${inConsensus("vl.")} THEN SIGN(vl.effective_score)::int
	ELSE vl.consensus_sign
END`

export const confirmedEarlyVotesSql = ({
	lyricScope = "TRUE",
	current = false,
	confirmer = HAS_STANDING,
}: {
	lyricScope?: string
	current?: boolean
	confirmer?: string
} = {}) => `SELECT r.user_id, r.lyrics_id, r.vote,
		vl.submitter_id, ${verdict} AS verdict
	FROM (${rankedVotes(`v.lyrics_id IN (SELECT id FROM lyrics WHERE consensus_at IS NOT NULL OR committee_approved_at IS NOT NULL) AND ${lyricScope}`)}) r
	JOIN lyrics vl ON vl.id = r.lyrics_id
	WHERE r.early_rank <= ${earlyVoters}
		${current ? `AND (vl.committee_approved_at IS NOT NULL OR ${inConsensus("vl.")})` : ""}
		AND (vl.committee_approved_at IS NOT NULL OR (
			SELECT COUNT(*) FROM votes v
			JOIN users u ON u.id = v.user_id
			WHERE v.lyrics_id = r.lyrics_id AND v.user_id <> r.user_id AND v.is_self_vote = 0
				AND v.vote = ${verdict} AND ${COUNTED_VOTE_PREDICATE} AND ${confirmer}
		) >= ${minConfirmers})`

const historicalConsensusAt = `COALESCE((
	SELECT MAX(r.first_cast_at) FROM (${rankedVotes("v.lyrics_id = lyrics.id")}) r
	WHERE r.early_rank <= ${earlyVoters}
), ${NOW_EPOCH})`

export async function syncConsensusAt(env: Env, lyricsId?: number): Promise<void> {
	await env.DB.prepare(
		`UPDATE lyrics SET consensus_at = ${lyricsId === undefined ? historicalConsensusAt : NOW_EPOCH},
			consensus_sign = CASE WHEN effective_score > 0 THEN 1 ELSE -1 END
		WHERE consensus_at IS NULL AND ${inConsensus()} ${lyricsId === undefined ? "" : "AND id = ?"}`
	)
		.bind(...(lyricsId === undefined ? [] : [lyricsId]))
		.run()
}

const earnedSql = `WITH early AS (${confirmedEarlyVotesSql({
	confirmer: `(u.id = ANY(?::int[]) OR u.id IN (${COUNCIL}))`,
})})
	SELECT user_id FROM early
	GROUP BY user_id
	HAVING SUM(CASE WHEN vote = verdict THEN 1 ELSE -1 END) >= ${minNet}
		AND COUNT(DISTINCT submitter_id) FILTER (WHERE vote = verdict) >= 2`

export async function refreshStanding(env: Env): Promise<{ flipped: number[]; passes: number }> {
	const granted = new Set<number>()
	let passes = 0
	while (passes < maxRefreshPasses) {
		passes++
		const earned = await env.DB.prepare(earnedSql)
			.bind([...granted])
			.all<{ user_id: number }>()
		const before = granted.size
		for (const r of earned.results) granted.add(Number(r.user_id))
		if (granted.size === before) break
	}
	const flipped = await writeStanding(env, [...granted])
	return { flipped, passes }
}

function writeStanding(env: Env, granted: number[]): Promise<number[]> {
	return env.DB.transaction(async (tx) => {
		const flipped = await tx
			.prepare(
				`WITH target AS (
					SELECT u.id, ((u.id = ANY(?::int[]) OR u.id IN (${COUNCIL}))
						AND u.banned_at IS NULL AND u.votes_discounted_at IS NULL) AS has_standing
					FROM users u
				)
				UPDATE users SET standing_at = CASE WHEN t.has_standing THEN ${NOW_EPOCH} END
				FROM target t
				WHERE users.id = t.id AND (users.standing_at IS NOT NULL) <> t.has_standing
				RETURNING users.id`
			)
			.bind(granted)
			.all<{ id: number }>()
		const ids = flipped.results.map((r) => Number(r.id))
		if (ids.length > 0) await markVotedLyricsStale(tx, ids)
		return ids
	})
}

function markVotedLyricsStale(tx: D1Compat, userIds: number[]) {
	return tx
		.prepare(
			`WITH target AS (
				SELECT id FROM lyrics
				WHERE deleted_at IS NULL
					AND id IN (SELECT lyrics_id FROM votes WHERE user_id = ANY(?::int[]))
				ORDER BY id
				FOR NO KEY UPDATE
			)
			UPDATE lyrics SET score_gen = lyrics.score_gen + 1
			FROM target WHERE lyrics.id = target.id`
		)
		.bind(userIds)
		.run()
}
