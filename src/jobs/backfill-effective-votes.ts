import { config } from "@/config"
import { scoredVotePredicate } from "@/db/predicates"
import type { Env } from "@/types"

const BATCH_SIZE = 200

/**
 * Fills lyrics.effective_votes for lyrics scored before the column existed. Reproduces the weights in
 * calculateScore (score-updater.ts) in SQL: a vote below the reputation floor or with no weight does
 * not count, and a self vote weighs reputation × selfVoteWeight. If those rules change, update this
 * to match. Lyrics with no counted votes get 0. Rescoring a lyric sets the column anyway, so this only
 * matters for lyrics nobody votes on again.
 *
 * Runs at startup next to live votes, so it walks the lyrics in small batches by id and skips any row
 * a recalculation holds (that recalculation writes the column itself) instead of waiting on it.
 */
export async function backfillEffectiveVotes(env: Env): Promise<{ updated: number }> {
	const floor = Number(config.reputation.voteWeightFloor)
	const selfWeight = Number(config.reputation.selfVoteWeight)
	let updated = 0
	let lastId = 0

	while (true) {
		const batch = await env.DB.prepare(
			`SELECT id FROM lyrics
			WHERE id > ? AND effective_votes IS NULL AND deleted_at IS NULL
			ORDER BY id LIMIT ?`
		)
			.bind(lastId, BATCH_SIZE)
			.all<{ id: number }>()
		const ids = (batch.results ?? []).map((r) => Number(r.id))
		if (ids.length === 0) break
		lastId = ids[ids.length - 1]

		const written = await env.DB.prepare(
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
			WHERE l.id IN (
				SELECT id FROM lyrics
				WHERE id = ANY(?::int[]) AND effective_votes IS NULL AND deleted_at IS NULL
				FOR UPDATE SKIP LOCKED
			)
			RETURNING l.id`
		)
			.bind(selfWeight, floor, ids)
			.all<{ id: number }>()
		updated += written.results?.length ?? 0

		await new Promise((resolve) => setImmediate(resolve))
	}
	return { updated }
}
