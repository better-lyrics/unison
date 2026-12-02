import { config } from "@/config"
import { NOW_EPOCH, scoredVotePredicate } from "@/db/predicates"
import { Logger } from "@/infra/logger"
import { recalculateScore, resyncProviderEntries } from "@/jobs/score-updater"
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

	// Each recalculation that moves a served score queues its videos for the refresh flusher.
	let repaired = 0
	for (const { id } of drifted.results ?? []) {
		try {
			await recalculateScore(env, id)
			repaired++
		} catch (err) {
			log.error("vote count repair failed", { lyricsId: id, error: String(err) })
		}
	}
	repaired += await resyncProviderEntries(env, scope).catch((err) => {
		log.error("provider entry repair failed", { error: String(err) })
		return 0
	})

	if (repaired > 0) log.info("vote count repair complete", { repaired })
	return { repaired }
}
