import { config } from "@/config"
import { recordFulfillment } from "@/db/fulfillments"
import { invalidateCacheForVideos, primaryCacheKey } from "@/db/lyrics"
import {
	AUTO_HIDE_PREDICATE_JOINED,
	NOW_EPOCH,
	freshKeyEndsAt,
	releasedWithin,
} from "@/db/predicates"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"

const log = new Logger("cron")

const HELD_UPLOADS = `FROM lyrics l JOIN users u ON u.id = l.submitter_id
	WHERE l.deleted_at IS NULL AND l.created_at < ${freshKeyEndsAt("u")}`

const { releaseIntervalSec, releaseLookbackSec } = config.freshKey

const UNCREDITED_WITH_DEMAND = `NOT EXISTS (SELECT 1 FROM request_fulfillments f WHERE f.lyrics_id = l.id)
	AND EXISTS (SELECT 1 FROM lyrics_requests r WHERE r.video_id = l.video_id)`

const releasedMarker = (lyricsId: number) => `fresh-release:${lyricsId}`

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
			const result = await recordFulfillment(
				env,
				{
					videoId: row.video_id,
					lyricsId: row.id,
					submitterId: row.submitter_id,
					submitterKeyId: row.key_id,
				},
				{ released: true }
			)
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
			AND ${UNCREDITED_WITH_DEMAND}`,
		[userIds]
	)
}

export const RELEASE_CRON = `*/${releaseIntervalSec / 60} * * * *`

export async function releaseFreshUploads(
	env: Env,
	windowSec = 4 * releaseIntervalSec
): Promise<{ videosEvicted: number; fulfilled: number }> {
	const scope = `${HELD_UPLOADS} AND ${releasedWithin("l.", "u", windowSec)}`
	const found = await env.DB.prepare(`SELECT l.id ${scope}`).all<{ id: number }>()
	const unseen: number[] = []
	for (const { id } of found.results) {
		if ((await env.CACHE.get(releasedMarker(id))) === null) unseen.push(id)
	}

	let videosEvicted = 0
	if (unseen.length > 0) {
		const videos = await env.DB.prepare(
			`SELECT video_id FROM lyrics WHERE id = ANY(?::int[])
			UNION
			SELECT video_id FROM lyrics_video_ids WHERE lyrics_id = ANY(?::int[])`
		)
			.bind(unseen, unseen)
			.all<{ video_id: string }>()
		const videoIds = videos.results.map((r) => r.video_id)
		env.LOOKUP_PURGE?.enqueue(unseen)
		await invalidateCacheForVideos(env, videoIds)
		const lingering = await Promise.all(videoIds.map((v) => env.CACHE.get(primaryCacheKey(v))))
		if (lingering.every((value) => value === null)) {
			for (const id of unseen) {
				await env.CACHE.put(releasedMarker(id), "1", { expirationTtl: releaseLookbackSec })
			}
		}
		videosEvicted = videoIds.length
	}

	const fulfilled = await recordReleasedFills(env, `${scope} AND ${UNCREDITED_WITH_DEMAND}`, [])
	return { videosEvicted, fulfilled }
}

export function releaseMissedUploads(
	env: Env
): Promise<{ videosEvicted: number; fulfilled: number }> {
	return releaseFreshUploads(env, releaseLookbackSec)
}
