import { config } from "@/config"
import { getPrimary } from "@/db/lyrics"
import { type RankingPayload, buildSharedRanking, cacheSharedRanking } from "@/db/rankings"
import { DIRTY_VIDEOS_KEY, REFRESHING_VIDEOS_KEY, nextRankingVersion } from "@/db/serve-cache"
import { invalidateLyrics, pushRefresh, refreshConfigured } from "@/infra/blyrics-api"
import { Logger } from "@/infra/logger"
import { lyricResponse } from "@/services/served-lyric"
import type { Env, LyricsResponse } from "@/types"

const log = new Logger("refresh")

/** The most items the Worker's /unison/refresh accepts in one request. */
export const WORKER_REFRESH_LIMIT = 100

export interface RefreshItem {
	videoId: string
	version: number
	unison: { found: true; data: LyricsResponse } | { found: false }
	ranking: RankingPayload
}

/**
 * Rebuilds what everyone is served for a video under a fresh version. The version is taken before
 * the reads, so a payload read later can never carry a lower version than one read earlier.
 */
export async function buildRefreshItem(env: Env, videoId: string): Promise<RefreshItem | null> {
	const version = await nextRankingVersion(env, videoId)
	if (version === null) return null
	const primary = await getPrimary(env, videoId, { fresh: true })
	const ranking = await buildSharedRanking(env, videoId, version, primary)
	await cacheSharedRanking(env, ranking)
	return {
		videoId,
		version,
		unison: primary ? { found: true, data: await lyricResponse(env, primary) } : { found: false },
		ranking,
	}
}

function chunkBySize<T extends { json: string }>(parts: readonly T[], maxBytes: number): T[][] {
	const chunks: T[][] = []
	let current: T[] = []
	let size = 0
	for (const part of parts) {
		const bytes = Buffer.byteLength(part.json)
		if (current.length > 0 && size + bytes > maxBytes) {
			chunks.push(current)
			current = []
			size = 0
		}
		current.push(part)
		size += bytes + 1
	}
	if (current.length > 0) chunks.push(current)
	return chunks
}

export type FlushResult = {
	videos: number
	pushed: number
	invalidated: number
	/** Videos neither pushed nor invalidated, put back on the queue for the next flush. */
	requeued: number
	/** Videos still queued after this batch, when the batch was full; 0 otherwise. */
	backlog: number
}

let warnedNoRefreshSecret = false

/**
 * Tells the Worker about a batch: a push of each rebuilt payload where it can, an invalidation
 * otherwise. Resolves to the videos the Worker heard nothing about, which must be retried.
 */
async function refreshVideos(
	env: Env,
	videoIds: readonly string[]
): Promise<{ pushed: number; invalidated: number; failed: string[] }> {
	// Nothing to tell: Unison's own copies were dropped when the videos were marked.
	if (!env.BLYRICS_API_INVALIDATE) return { pushed: 0, invalidated: 0, failed: [] }
	if (!refreshConfigured(env)) {
		if (!warnedNoRefreshSecret) {
			warnedNoRefreshSecret = true
			log.warn("BLYRICS_API_REFRESH_SECRET is not set; refreshes fall back to invalidation")
		}
		const ok = await invalidateLyrics(env, videoIds)
		return ok
			? { pushed: 0, invalidated: videoIds.length, failed: [] }
			: { pushed: 0, invalidated: 0, failed: [...videoIds] }
	}

	const { maxBodyBytes, timeoutMs } = config.providerRanking.refresh
	const parts: { videoId: string; version: number; json: string }[] = []
	const fallback: string[] = []
	const versions = new Map<string, number>()
	for (const videoId of videoIds) {
		try {
			const item = await buildRefreshItem(env, videoId)
			if (item) parts.push({ videoId, version: item.version, json: JSON.stringify(item) })
			else fallback.push(videoId)
		} catch (err) {
			log.error("refresh rebuild failed", { videoId, error: String(err) })
			fallback.push(videoId)
		}
	}

	let pushed = 0
	for (const chunk of chunkBySize(parts, maxBodyBytes)) {
		const body = `{"items":[${chunk.map((p) => p.json).join(",")}]}`
		if (await pushRefresh(env, chunk, body, timeoutMs)) {
			pushed += chunk.length
			continue
		}
		// The push may still land late, so the invalidation carries its version and the Worker refuses it.
		for (const part of chunk) {
			fallback.push(part.videoId)
			versions.set(part.videoId, part.version)
		}
	}
	if (fallback.length === 0) return { pushed, invalidated: 0, failed: [] }
	return (await invalidateLyrics(env, fallback, versions))
		? { pushed, invalidated: fallback.length, failed: [] }
		: { pushed, invalidated: 0, failed: fallback }
}

/**
 * Claims a batch of dirty videos, rebuilds each once, and pushes them to the Worker. Anything that
 * cannot be rebuilt or pushed falls back to the plain invalidation, so the Worker never keeps a copy
 * Unison could not vouch for. Claimed videos sit in a second set until the Worker has heard about
 * them, so a crash or a failed call retries them instead of losing them (at least once).
 */
export async function flushDirtyVideos(env: Env): Promise<FlushResult> {
	const batch = Math.max(1, Math.min(config.providerRanking.refresh.batch, WORKER_REFRESH_LIMIT))
	const videoIds = await env.CACHE.sClaim(DIRTY_VIDEOS_KEY, REFRESHING_VIDEOS_KEY, batch)
	if (videoIds.length === 0) {
		return { videos: 0, pushed: 0, invalidated: 0, requeued: 0, backlog: 0 }
	}
	// Only a full batch can have left videos behind, so an idle queue costs no extra round trip.
	const backlog = videoIds.length < batch ? 0 : ((await env.CACHE.sCard(DIRTY_VIDEOS_KEY)) ?? 0)

	let retry: readonly string[] = videoIds
	try {
		const result = await refreshVideos(env, videoIds)
		retry = result.failed
		return {
			videos: videoIds.length,
			pushed: result.pushed,
			invalidated: result.invalidated,
			requeued: retry.length,
			backlog,
		}
	} finally {
		// A video that cannot be requeued stays claimed, and the next start requeues it.
		if (retry.length === 0 || (await env.CACHE.sAdd(DIRTY_VIDEOS_KEY, retry))) {
			await env.CACHE.sRem(REFRESHING_VIDEOS_KEY, videoIds)
		}
	}
}

/**
 * Flushes the dirty set every interval. Videos a previous process claimed but never finished go back
 * on the queue first. The returned stop function clears the timer and waits for the flush in flight.
 */
export function startRefreshFlusher(env: Env): () => Promise<void> {
	const { intervalMs, timeoutMs, backlogWarn } = config.providerRanking.refresh
	let inFlight: Promise<void> | null = env.CACHE.sMoveAll(REFRESHING_VIDEOS_KEY, DIRTY_VIDEOS_KEY)
		.then((requeued) => {
			if (requeued) log.info("requeued unfinished refreshes", { requeued })
		})
		.finally(() => {
			inFlight = null
		})
	const timer = setInterval(() => {
		if (inFlight) return
		inFlight = flushDirtyVideos(env)
			.then((result) => {
				if (result.backlog > backlogWarn) log.warn("refresh backlog growing", result)
				if (result.requeued > 0) log.warn("refresh could not reach the Worker", result)
				else if (result.invalidated > 0) log.warn("refresh fell back to invalidation", result)
				else if (result.videos > 0) log.debug("refresh flushed", result)
			})
			.catch((err) => log.error("refresh flush failed", { error: (err as Error).message }))
			.finally(() => {
				inFlight = null
			})
	}, intervalMs)
	timer.unref()
	return async () => {
		clearInterval(timer)
		const running = inFlight
		if (!running) return
		// A flush cut short is requeued on the next start, so shutdown waits only so long.
		await Promise.race([
			running,
			new Promise<void>((resolve) => setTimeout(resolve, timeoutMs * 2).unref()),
		])
	}
}
