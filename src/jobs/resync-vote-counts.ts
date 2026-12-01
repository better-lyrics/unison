import { config } from "@/config"
import { NOW_EPOCH, scoredVotePredicate } from "@/db/predicates"
import { notifyLyricsInvalidated } from "@/infra/blyrics-api"
import { Logger } from "@/infra/logger"
import { recalculateScore } from "@/jobs/score-updater"
import type { Env } from "@/types"

const log = new Logger("cron")

const counted = (vote: 1 | -1) =>
	`(SELECT COUNT(*) FROM votes v JOIN users u ON u.id = v.user_id
		WHERE v.lyrics_id = lyrics.id AND v.vote = ${vote} AND ${scoredVotePredicate()})`

export async function resyncVoteCounts(
	env: Env,
	scope: { downvotedBy?: number; maturedOnly?: boolean } = {}
): Promise<{ repaired: number }> {
	const scoped = scope.downvotedBy !== undefined
	const drifted = await env.DB.prepare(
		`SELECT id FROM lyrics
		 WHERE deleted_at IS NULL
		   ${scoped ? "AND id IN (SELECT lyrics_id FROM votes WHERE user_id = ? AND vote = -1)" : ""}
		   AND (
			id IN (SELECT lyrics_id FROM votes WHERE counts_at > ${NOW_EPOCH} - ? AND counts_at <= ${NOW_EPOCH})
			${scope.maturedOnly ? "" : `OR upvotes <> ${counted(1)} OR downvotes <> ${counted(-1)}`}
		   )
		 ORDER BY id`
	)
		.bind(...(scoped ? [scope.downvotedBy] : []), config.voteBudget.maturedLookbackSec)
		.all<{ id: number }>()

	let repaired = 0
	const invalidated = new Set<string>()
	for (const { id } of drifted.results ?? []) {
		try {
			await recalculateScore(env, id, { invalidated })
			repaired++
			if (invalidated.size >= config.cache.bulkEvict.batch) {
				notifyLyricsInvalidated(env, [...invalidated])
				invalidated.clear()
			}
		} catch (err) {
			log.error("vote count repair failed", { lyricsId: id, error: String(err) })
		}
	}
	notifyLyricsInvalidated(env, [...invalidated])

	if (repaired > 0) log.info("vote count repair complete", { repaired })
	return { repaired }
}
