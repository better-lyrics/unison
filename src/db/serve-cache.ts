import { type InvalidationVersions, notifyLyricsInvalidated } from "@/infra/blyrics-api"
import type { Env } from "@/types"

export const primaryCacheKey = (videoId: string) => `v:${videoId}`
export const rankingCacheKey = (videoId: string) => `r:${videoId}`
export const rankingVersionKey = (videoId: string) => `rv:${videoId}`
export const DIRTY_VIDEOS_KEY = "dirty:videos"
/** Videos the flusher took off the dirty set and has not finished; requeued if it dies mid-batch. */
export const REFRESHING_VIDEOS_KEY = "dirty:videos:refreshing"

/**
 * Videos a batch of removals touched, with the version each removal bumped. The batch notifies the
 * Worker once at the end with notifyInvalidated.
 */
export type InvalidationSink = Map<string, number | null>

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
 * When the queue cannot be written the Worker is told to drop its copies instead, with `versions`
 * when the caller bumped them. `primary: false` keeps the lyric copy when only the ranking changed.
 */
export async function markVideosDirty(
	env: Env,
	videoIds: readonly string[],
	opts: { primary?: boolean; versions?: InvalidationVersions } = {}
): Promise<void> {
	const unique = [...new Set(videoIds)]
	if (unique.length === 0) return
	await dropServedCopies(env, unique, opts)
	if ((await env.CACHE.sAdd(DIRTY_VIDEOS_KEY, unique)) === false) {
		notifyLyricsInvalidated(env, unique, opts.versions)
	}
}

/**
 * A removal (delete, ban, council hide) bumps the version before anything else, and the invalidation
 * that follows carries it, so a push computed before the removal but delivered after the invalidation
 * is refused by the Worker. Resolves to the bumped versions.
 */
export async function markVideosRemoved(
	env: Env,
	videoIds: readonly string[]
): Promise<Map<string, number | null>> {
	const unique = [...new Set(videoIds)]
	const versions = new Map(
		await Promise.all(
			unique.map(async (videoId) => [videoId, await nextRankingVersion(env, videoId)] as const)
		)
	)
	await markVideosDirty(env, unique, { versions })
	return versions
}

/** Adds removals to a sink, keeping the highest version seen for each video. */
export function addToSink(sink: InvalidationSink, versions: ReadonlyMap<string, number | null>) {
	for (const [videoId, version] of versions) {
		const held = sink.get(videoId)
		sink.set(videoId, held == null ? version : version == null ? held : Math.max(held, version))
	}
}

/** Tells the Worker about every removal a sink collected, with their versions. */
export function notifyInvalidated(env: Env, sink: InvalidationSink): void {
	notifyLyricsInvalidated(env, [...sink.keys()], sink)
}
