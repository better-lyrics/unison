import { config } from "@/config"
import { markedVideos } from "@/db/ai-songs"
import { runOnce } from "@/db/boot-tasks"
import { invalidateCacheForHomeVideos, invalidateCacheForVideos } from "@/db/lyrics"
import { AUTO_HIDE_PREDICATE_JOINED } from "@/db/predicates"
import type { Env } from "@/types"

const TASK = "evict-primaries-standing-proof"

export function evictContestedPrimaries(env: Env): Promise<number | null> {
	return runOnce(env, TASK, async () => {
		const videos = await env.DB.prepare(
			`SELECT lvi.video_id FROM lyrics_video_ids lvi
			JOIN lyrics l ON l.id = lvi.lyrics_id
			WHERE l.deleted_at IS NULL AND NOT ${AUTO_HIDE_PREDICATE_JOINED}
			GROUP BY lvi.video_id
			HAVING COUNT(*) >= 2
			ORDER BY lvi.video_id`
		).all<{ video_id: string }>()
		const ids = videos.results.map((r) => r.video_id)
		const { batch, gapMs } = config.cache.bulkEvict
		for (let start = 0; start < ids.length; start += batch) {
			await invalidateCacheForVideos(env, ids.slice(start, start + batch))
			await new Promise((resolve) => setTimeout(resolve, gapMs))
		}
		return ids.length
	})
}

export function evictAiSongPrimaries(env: Env): Promise<number | null> {
	return runOnce(env, "evict-primaries-ai-songs", async () => {
		const ids = await markedVideos(env)
		await invalidateCacheForHomeVideos(env, ids)
		return ids.length
	})
}
