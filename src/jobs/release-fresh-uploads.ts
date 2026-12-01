import { config } from "@/config"
import { invalidateCacheForVideos } from "@/db/lyrics"
import { NOW_EPOCH } from "@/db/predicates"
import type { Env } from "@/types"

const { holdSec, releaseLookbackSec } = config.submission.freshKey

export async function evictReleasedUploads(env: Env): Promise<number> {
	const released = `SELECT l.id FROM lyrics l JOIN users u ON u.id = l.submitter_id
		WHERE l.deleted_at IS NULL
			AND u.created_at <= ${NOW_EPOCH} - ${holdSec}
			AND u.created_at > ${NOW_EPOCH} - ${holdSec + releaseLookbackSec}`
	const videos = await env.DB.prepare(
		`SELECT video_id FROM lyrics WHERE id IN (${released})
		UNION
		SELECT video_id FROM lyrics_video_ids WHERE lyrics_id IN (${released})`
	).all<{ video_id: string }>()
	const ids = videos.results.map((r) => r.video_id)
	await invalidateCacheForVideos(env, ids)
	return ids.length
}
