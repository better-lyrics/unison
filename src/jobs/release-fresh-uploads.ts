import { config } from "@/config"
import { recordFulfillment } from "@/db/fulfillments"
import { invalidateCacheForVideos } from "@/db/lyrics"
import { AUTO_HIDE_PREDICATE_JOINED, NOW_EPOCH, freshKeyExempt } from "@/db/predicates"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"

const log = new Logger("cron")

const { holdSec, releaseLookbackSec } = config.freshKey

const RELEASED = `FROM lyrics l JOIN users u ON u.id = l.submitter_id
	WHERE l.deleted_at IS NULL
		AND u.created_at <= ${NOW_EPOCH} - ${holdSec}
		AND u.created_at > ${NOW_EPOCH} - ${holdSec + releaseLookbackSec}
		AND l.created_at < u.created_at + ${holdSec}
		AND NOT ${freshKeyExempt("u")}`

export async function releaseFreshUploads(
	env: Env
): Promise<{ evicted: number; fulfilled: number }> {
	const released = `SELECT l.id ${RELEASED}`
	const videos = await env.DB.prepare(
		`SELECT video_id FROM lyrics WHERE id IN (${released})
		UNION
		SELECT video_id FROM lyrics_video_ids WHERE lyrics_id IN (${released})`
	).all<{ video_id: string }>()
	await invalidateCacheForVideos(
		env,
		videos.results.map((r) => r.video_id)
	)

	const fillers = await env.DB.prepare(
		`SELECT l.id, l.video_id, l.submitter_id, u.key_id ${RELEASED}
			AND l.sync_type IN ('linesync', 'richsync') AND NOT ${AUTO_HIDE_PREDICATE_JOINED}
		ORDER BY l.id`
	).all<{ id: number; video_id: string; submitter_id: number; key_id: string }>()
	let fulfilled = 0
	for (const row of fillers.results) {
		try {
			const result = await recordFulfillment(env, {
				videoId: row.video_id,
				lyricsId: row.id,
				submitterId: row.submitter_id,
				submitterKeyId: row.key_id,
			})
			if (result.recorded) fulfilled++
		} catch (err) {
			log.error("released upload fulfillment failed", { lyricsId: row.id, error: String(err) })
		}
	}
	return { evicted: videos.results.length, fulfilled }
}
