import { config } from "@/config"
import { getPrimary } from "@/db/lyrics"
import { type RankingPayload, buildSharedRanking, cacheSharedRanking } from "@/db/rankings"
import { DIRTY_VIDEOS_KEY, rankingVersionKey } from "@/db/serve-cache"
import { notifyLyricsInvalidated, pushRefresh } from "@/infra/blyrics-api"
import { Logger } from "@/infra/logger"
import { lyricResponse } from "@/services/served-lyric"
import type { Env, LyricsResponse } from "@/types"

const log = new Logger("refresh")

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
	const version = await env.CACHE.incr(rankingVersionKey(videoId))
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

function chunkBySize(parts: { videoId: string; json: string }[], maxBytes: number) {
	const chunks: { videoId: string; json: string }[][] = []
	let current: { videoId: string; json: string }[] = []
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

/**
 * Pops a batch of dirty videos, rebuilds each once, and pushes them to the Worker. Anything that
 * cannot be rebuilt or pushed falls back to the plain invalidation, so the Worker never keeps a copy
 * Unison could not vouch for.
 */
export async function flushDirtyVideos(
	env: Env
): Promise<{ videos: number; pushed: number; invalidated: number }> {
	const { batch, maxBodyBytes, timeoutMs } = config.providerRanking.refresh
	const videoIds = await env.CACHE.sPop(DIRTY_VIDEOS_KEY, batch)
	if (videoIds.length === 0) return { videos: 0, pushed: 0, invalidated: 0 }

	const parts: { videoId: string; json: string }[] = []
	const fallback: string[] = []
	for (const videoId of videoIds) {
		try {
			const item = await buildRefreshItem(env, videoId)
			if (item) parts.push({ videoId, json: JSON.stringify(item) })
			else fallback.push(videoId)
		} catch (err) {
			log.error("refresh rebuild failed", { videoId, error: String(err) })
			fallback.push(videoId)
		}
	}

	let pushed = 0
	for (const chunk of chunkBySize(parts, maxBodyBytes)) {
		const body = `{"items":[${chunk.map((p) => p.json).join(",")}]}`
		if (await pushRefresh(env, chunk, body, timeoutMs)) pushed += chunk.length
		else fallback.push(...chunk.map((p) => p.videoId))
	}
	notifyLyricsInvalidated(env, fallback)
	return { videos: videoIds.length, pushed, invalidated: fallback.length }
}

export function startRefreshFlusher(env: Env): () => void {
	let running = false
	const timer = setInterval(() => {
		if (running) return
		running = true
		flushDirtyVideos(env)
			.then((result) => {
				if (result.invalidated > 0) log.warn("refresh fell back to invalidation", result)
				else if (result.videos > 0) log.debug("refresh flushed", result)
			})
			.catch((err) => log.error("refresh flush failed", { error: (err as Error).message }))
			.finally(() => {
				running = false
			})
	}, config.providerRanking.refresh.intervalMs)
	timer.unref()
	return () => clearInterval(timer)
}
