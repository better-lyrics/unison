import { config } from "@/config"
import { scoredVotePredicate } from "@/db/predicates"
import type { Env } from "@/types"

/**
 * Fills lyrics.effective_votes for lyrics scored before the column existed. Reproduces the weights in
 * calculateScore (score-updater.ts) in SQL: a vote below the reputation floor or with no weight does
 * not count, and a self vote weighs reputation × selfVoteWeight. If those rules change, update this
 * to match. Lyrics with no counted votes get 0. Rescoring a lyric sets the column anyway, so this only
 * matters for lyrics nobody votes on again.
 */
export async function backfillEffectiveVotes(env: Env): Promise<{ updated: number }> {
	const floor = Number(config.reputation.voteWeightFloor)
	const selfWeight = Number(config.reputation.selfVoteWeight)
	const updated = await env.DB.prepare(
		`UPDATE lyrics l SET effective_votes = COALESCE((
			SELECT SUM(w.weight) * SUM(w.weight) / SUM(w.weight * w.weight)
			FROM (
				SELECT CASE WHEN v.is_self_vote <> 0 THEN u.reputation * ? ELSE u.reputation END AS weight
				FROM votes v
				JOIN users u ON v.user_id = u.id
				WHERE v.lyrics_id = l.id AND ${scoredVotePredicate()} AND u.reputation >= ?
			) w
			WHERE w.weight > 0
		), 0)
		WHERE l.effective_votes IS NULL AND l.deleted_at IS NULL
		RETURNING l.id`
	)
		.bind(selfWeight, floor)
		.all<{ id: number }>()
	return { updated: updated.results?.length ?? 0 }
}
