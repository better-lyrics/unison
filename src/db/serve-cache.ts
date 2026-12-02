import { notifyLyricsInvalidated } from "@/infra/blyrics-api"
import type { Env } from "@/types"

export const primaryCacheKey = (videoId: string) => `v:${videoId}`
export const rankingCacheKey = (videoId: string) => `r:${videoId}`
export const rankingVersionKey = (videoId: string) => `rv:${videoId}`
export const DIRTY_VIDEOS_KEY = "dirty:videos"

/**
 * The next ranking version for a video. Never below the epoch in milliseconds, so a counter Redis lost
 * (flush, restart, eviction) restarts above every version the Worker has already seen.
 */
export const nextRankingVersion = (env: Env, videoId: string): Promise<number | null> =>
	env.CACHE.bumpVersion(rankingVersionKey(videoId), Date.now())

/** Drops Unison's own served copies, so live lookups rebuild from the database. */
export async function dropServedCopies(
	env: Env,
	videoIds: readonly string[],
	opts: { primary?: boolean } = {}
): Promise<void> {
	await Promise.all(
		[...new Set(videoIds)].flatMap((videoId) => [
			env.CACHE.delete(rankingCacheKey(videoId)),
			...(opts.primary === false ? [] : [env.CACHE.delete(primaryCacheKey(videoId))]),
		])
	)
}

/**
 * Something served for these videos changed. Drops Unison's own copies so live lookups are exact at
 * once, and queues the videos for the refresh flusher, which rebuilds and pushes them to the Worker.
 * When the queue cannot be written the Worker is told to drop its copies instead.
 * `primary: false` keeps the lyric copy when only the ranking changed.
 */
export async function markVideosDirty(
	env: Env,
	videoIds: readonly string[],
	opts: { primary?: boolean } = {}
): Promise<void> {
	const unique = [...new Set(videoIds)]
	if (unique.length === 0) return
	await dropServedCopies(env, unique, opts)
	if ((await env.CACHE.sAdd(DIRTY_VIDEOS_KEY, unique)) === false) {
		notifyLyricsInvalidated(env, unique)
	}
}

/**
 * A removal (delete, ban, council hide) also bumps the version, so a push computed before the removal
 * but delivered after its invalidation can never outrank the push that follows it.
 */
export async function markVideosRemoved(env: Env, videoIds: readonly string[]): Promise<void> {
	const unique = [...new Set(videoIds)]
	await Promise.all(unique.map((videoId) => nextRankingVersion(env, videoId)))
	await markVideosDirty(env, unique)
}
