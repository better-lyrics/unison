import { config } from "@/config"
import { recordFulfillment } from "@/db/fulfillments"
import { invalidateCacheForVideos } from "@/db/lyrics"
import {
	AUTO_HIDE_PREDICATE_JOINED,
	NOW_EPOCH,
	freshKeyEndedBetween,
	freshKeyEndsAt,
} from "@/db/predicates"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"

const log = new Logger("cron")

const { releaseLookbackSec } = config.freshKey

const HELD_UPLOADS = `FROM lyrics l JOIN users u ON u.id = l.submitter_id
	WHERE l.deleted_at IS NULL AND l.created_at < ${freshKeyEndsAt("u")}`

const RECENTLY_RELEASED = `${HELD_UPLOADS}
	AND ${freshKeyEndedBetween("u", `${NOW_EPOCH} - ${releaseLookbackSec}`, NOW_EPOCH)}`

async function recordReleasedFills(env: Env, scope: string, binds: unknown[]): Promise<number> {
	const fillers = await env.DB.prepare(
		`SELECT l.id, l.video_id, l.submitter_id, u.key_id ${scope}
			AND l.sync_type IN ('linesync', 'richsync') AND NOT ${AUTO_HIDE_PREDICATE_JOINED}
		ORDER BY l.id`
	)
		.bind(...binds)
		.all<{ id: number; video_id: string; submitter_id: number; key_id: string }>()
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
	return fulfilled
}

export function recordReleasedFillsFor(env: Env, userIds: number[]): Promise<number> {
	if (userIds.length === 0) return Promise.resolve(0)
	return recordReleasedFills(
		env,
		`${HELD_UPLOADS} AND u.id = ANY(?::int[]) AND ${freshKeyEndsAt("u")} <= ${NOW_EPOCH}
			AND EXISTS (SELECT 1 FROM lyrics_requests r WHERE r.video_id = l.video_id)`,
		[userIds]
	)
}

export async function releaseFreshUploads(
	env: Env
): Promise<{ evicted: number; fulfilled: number }> {
	const released = `SELECT l.id ${RECENTLY_RELEASED}`
	const videos = await env.DB.prepare(
		`SELECT video_id FROM lyrics WHERE id IN (${released})
		UNION
		SELECT video_id FROM lyrics_video_ids WHERE lyrics_id IN (${released})`
	).all<{ video_id: string }>()
	await invalidateCacheForVideos(
		env,
		videos.results.map((r) => r.video_id)
	)
	const fulfilled = await recordReleasedFills(env, RECENTLY_RELEASED, [])
	return { evicted: videos.results.length, fulfilled }
}
