import { config } from "@/config"
import {
	COUNTED_VOTE_PREDICATE,
	NOW_EPOCH,
	councilMember,
	countedFrom,
	hasStanding,
	inConsensus,
} from "@/db/predicates"
import type { D1Compat } from "@/infra/database"
import type { Env } from "@/types"

const { earlyVoters, minNet, minConfirmers, maxRefreshPasses } = config.standing

const rankedVotes = (
	lyricFilter: string
) => `SELECT v.user_id, v.lyrics_id, v.vote, v.created_at, ${countedFrom("v")} AS counted_from,
		ROW_NUMBER() OVER (PARTITION BY v.lyrics_id ORDER BY ${countedFrom("v")}, v.user_id) AS early_rank
	FROM votes v
	JOIN users u ON u.id = v.user_id
	WHERE v.is_self_vote = 0 AND ${COUNTED_VOTE_PREDICATE} AND ${lyricFilter}`

const HAS_STANDING = hasStanding("u")

const VERDICT =
	"CASE WHEN vl.committee_approved_at IS NOT NULL THEN 1 ELSE SIGN(vl.effective_score)::int END"
const HAS_VERDICT = (l: string) => `(${l}committee_approved_at IS NOT NULL OR ${inConsensus(l)})`

const sealCutoff = () =>
	config.standing.sealCutoff
		? "AND (vl.committee_approved_at IS NULL OR r.counted_from < vl.committee_approved_at)"
		: ""

const confirmers = (confirmer: string, after: string, before?: string) => `(
	SELECT COUNT(*) FROM votes v
	JOIN users u ON u.id = v.user_id
	WHERE v.lyrics_id = r.lyrics_id AND v.user_id <> r.user_id AND v.is_self_vote = 0
		AND ${countedFrom("v")} > ${after} ${before ? `AND ${countedFrom("v")} < ${before}` : ""}
		AND v.vote = ${VERDICT} AND ${COUNTED_VOTE_PREDICATE} AND ${confirmer}
)`

const changedAfterOutcome = (confirmer: string) => `CASE WHEN vl.committee_approved_at IS NOT NULL
		THEN ${config.standing.sealCutoff} AND r.created_at >= vl.committee_approved_at
		ELSE r.created_at > r.counted_from
			AND ${confirmers(confirmer, "r.counted_from", "r.created_at")} >= ${minConfirmers}
	END`

export const confirmedEarlyVotesSql = ({
	lyricScope = "TRUE",
	confirmer = HAS_STANDING,
	forStanding = false,
}: {
	lyricScope?: string
	confirmer?: string
	forStanding?: boolean
} = {}) => `SELECT r.user_id, r.lyrics_id, r.vote,
		vl.submitter_id, ${VERDICT} AS verdict${forStanding ? `, ${changedAfterOutcome(confirmer)} AS changed_after_outcome` : ""}
	FROM (${rankedVotes(`v.lyrics_id IN (SELECT id FROM lyrics WHERE ${HAS_VERDICT("")}) AND ${lyricScope}`)}) r
	JOIN lyrics vl ON vl.id = r.lyrics_id
	WHERE r.early_rank <= ${earlyVoters} AND ${HAS_VERDICT("vl.")}
		${forStanding ? sealCutoff() : ""}
		AND (vl.committee_approved_at IS NOT NULL OR ${confirmers(confirmer, "r.counted_from")} >= ${minConfirmers})`

const earnedSql = () => `WITH granted AS (SELECT UNNEST(?::int[]) AS id),
	early AS (${confirmedEarlyVotesSql({
		confirmer: `(u.id IN (SELECT id FROM granted) OR ${councilMember("u.id")})`,
		forStanding: true,
	})})
	SELECT user_id FROM (
		SELECT user_id, submitter_id, vote = verdict AND NOT changed_after_outcome AS credited FROM early
	) e
	GROUP BY user_id
	HAVING SUM(CASE WHEN credited THEN 1 ELSE -1 END) >= ${minNet}
		AND COUNT(DISTINCT submitter_id) FILTER (WHERE credited) >= 2`

export async function refreshStanding(env: Env): Promise<{ flipped: number[]; passes: number }> {
	const granted = new Set<number>()
	let passes = 0
	while (passes < maxRefreshPasses) {
		passes++
		const earned = await env.DB.prepare(earnedSql())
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
					SELECT u.id, ((u.id = ANY(?::int[]) OR ${councilMember("u.id")})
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
