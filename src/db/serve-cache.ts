import type { Env } from "@/types"

export const primaryCacheKey = (videoId: string) => `v:${videoId}`
export const rankingCacheKey = (videoId: string) => `r:${videoId}`
export const rankingVersionKey = (videoId: string) => `rv:${videoId}`
export const DIRTY_VIDEOS_KEY = "dirty:videos"

/**
 * Something served for these videos changed. Drops Unison's own copies so live lookups are exact at
 * once, and queues the videos for the refresh flusher, which rebuilds and pushes them to the Worker.
 * `primary: false` keeps the lyric copy when only the ranking changed.
 */
export async function markVideosDirty(
	env: Env,
	videoIds: readonly string[],
	opts: { primary?: boolean } = {}
): Promise<void> {
	const unique = [...new Set(videoIds)]
	if (unique.length === 0) return
	await Promise.all(
		unique.flatMap((videoId) => [
			env.CACHE.delete(rankingCacheKey(videoId)),
			...(opts.primary === false ? [] : [env.CACHE.delete(primaryCacheKey(videoId))]),
		])
	)
	await env.CACHE.sAdd(DIRTY_VIDEOS_KEY, unique)
}

/**
 * A removal (delete, ban, council hide) also bumps the version, so a push computed before the removal
 * but delivered after its invalidation can never outrank the push that follows it.
 */
export async function markVideosRemoved(env: Env, videoIds: readonly string[]): Promise<void> {
	const unique = [...new Set(videoIds)]
	await Promise.all(unique.map((videoId) => env.CACHE.incr(rankingVersionKey(videoId))))
	await markVideosDirty(env, unique)
}
