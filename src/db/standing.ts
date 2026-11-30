import { config } from "@/config"
import { COUNTED_VOTE_PREDICATE, IN_CONSENSUS, NOW_EPOCH } from "@/db/predicates"
import type { Env } from "@/types"

const { earlyVoters, minNet } = config.standing

const rankedVotes = (
	lyricFilter: string
) => `SELECT v.user_id, v.lyrics_id, v.vote, v.first_cast_at,
		ROW_NUMBER() OVER (PARTITION BY v.lyrics_id ORDER BY v.first_cast_at, v.user_id) AS early_rank
	FROM votes v
	JOIN users u ON u.id = v.user_id
	WHERE v.is_self_vote = 0 AND ${COUNTED_VOTE_PREDICATE} AND ${lyricFilter}`

export const earlyVotesSql = (
	lyricScope = "TRUE"
) => `SELECT r.user_id, r.lyrics_id, r.vote, cl.consensus_sign, cl.submitter_id
	FROM (${rankedVotes(`v.lyrics_id IN (SELECT id FROM lyrics WHERE consensus_at IS NOT NULL) AND ${lyricScope}`)}) r
	JOIN lyrics cl ON cl.id = r.lyrics_id
	WHERE r.early_rank <= ${earlyVoters}`

const historicalConsensusAt = `COALESCE((
	SELECT MAX(r.first_cast_at) FROM (${rankedVotes("v.lyrics_id = lyrics.id")}) r
	WHERE r.early_rank <= ${earlyVoters}
), ${NOW_EPOCH})`

export async function syncConsensusAt(env: Env, lyricsId?: number): Promise<void> {
	await env.DB.prepare(
		`UPDATE lyrics SET consensus_at = ${lyricsId === undefined ? historicalConsensusAt : NOW_EPOCH},
			consensus_sign = CASE WHEN effective_score > 0 THEN 1 ELSE -1 END
		WHERE consensus_at IS NULL AND ${IN_CONSENSUS} ${lyricsId === undefined ? "" : "AND id = ?"}`
	)
		.bind(...(lyricsId === undefined ? [] : [lyricsId]))
		.run()
}

export async function refreshStanding(env: Env): Promise<number[]> {
	const flipped = await env.DB.prepare(
		`WITH early AS (${earlyVotesSql()}),
		earned AS (
			SELECT user_id FROM early
			GROUP BY user_id
			HAVING SUM(CASE WHEN vote = consensus_sign THEN 1 ELSE -1 END) >= ${minNet}
				AND COUNT(DISTINCT submitter_id) FILTER (WHERE vote = consensus_sign) >= 2
		),
		qualified AS (
			SELECT user_id FROM earned
			UNION
			SELECT user_id FROM committee_members
		),
		target AS (
			SELECT u.id, (q.user_id IS NOT NULL AND u.banned_at IS NULL
				AND u.votes_discounted_at IS NULL) AS has_standing
			FROM users u
			LEFT JOIN qualified q ON q.user_id = u.id
		)
		UPDATE users SET standing_at = CASE WHEN t.has_standing THEN ${NOW_EPOCH} END
		FROM target t
		WHERE users.id = t.id AND (users.standing_at IS NOT NULL) <> t.has_standing
		RETURNING users.id`
	).all<{ id: number }>()
	return flipped.results.map((r) => Number(r.id))
}
