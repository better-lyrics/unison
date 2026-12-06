import { Logger } from "@/infra/logger"
import type { Env } from "@/types"

const log = new Logger("blyrics-api")

const BATCH_SIZE = 500
const TIMEOUT_MS = 5000

/**
 * videoId -> the ranking version Unison bumped when it stopped vouching for its served copy; null
 * when the bump failed (the Worker then keeps its stored version, as before versions were sent).
 */
export type InvalidationVersions = ReadonlyMap<string, number | null>

/**
 * Tells the Better Lyrics API that what Unison serves for these videos changed, so it drops its shared
 * copy. With `versions`, the Worker also raises the video's stored version to at least that number, so
 * a refresh push built before the change but delivered after this call cannot bring the old copy back.
 * Resolves to whether every batch was accepted (true when nothing needed sending); never rejects.
 */
export async function invalidateLyrics(
	env: Env,
	videoIds: readonly string[],
	versions?: InvalidationVersions
): Promise<boolean> {
	const target = env.BLYRICS_API_INVALIDATE
	if (!target || videoIds.length === 0) return true

	const unique = [...new Set(videoIds)]
	const batches: string[][] = []
	for (let i = 0; i < unique.length; i += BATCH_SIZE) batches.push(unique.slice(i, i + BATCH_SIZE))
	const results = await Promise.all(
		batches.map(async (batch) => {
			const batchVersions = versionsFor(batch, versions)
			try {
				const res = await fetch(target.url, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${target.secret}`,
					},
					body: JSON.stringify(
						batchVersions ? { videoIds: batch, versions: batchVersions } : { videoIds: batch }
					),
					signal: AbortSignal.timeout(TIMEOUT_MS),
				})
				if (!res.ok) log.warn("invalidate rejected", { status: res.status, count: batch.length })
				return res.ok
			} catch (err) {
				log.warn("invalidate failed", { error: (err as Error).message, count: batch.length })
				return false
			}
		})
	)
	return results.every(Boolean)
}

function versionsFor(
	batch: readonly string[],
	versions: InvalidationVersions | undefined
): Record<string, number> | null {
	if (!versions) return null
	const out: Record<string, number> = {}
	for (const videoId of batch) {
		const version = versions.get(videoId)
		if (typeof version === "number") out[videoId] = version
	}
	return Object.keys(out).length > 0 ? out : null
}

/**
 * Fire-and-forget form of invalidateLyrics: a missed call only leaves the Better Lyrics copy stale
 * until its own TTL, and its live lookup corrects the client on the same request.
 */
export function notifyLyricsInvalidated(
	env: Env,
	videoIds: readonly string[],
	versions?: InvalidationVersions
): void {
	invalidateLyrics(env, videoIds, versions).catch((err) =>
		log.warn("invalidate failed", { error: (err as Error).message })
	)
}

/** The refresh endpoint sits beside the invalidate one on the same Worker. */
export function refreshUrl(invalidateUrl: string): string {
	return new URL("/unison/refresh", invalidateUrl).toString()
}

/**
 * Whether refresh pushes can be sent: they need the Worker's URL and their own secret, since a push
 * writes what everyone is served and the invalidate secret only lets a caller drop copies.
 */
export const refreshConfigured = (env: Env): boolean =>
	Boolean(env.BLYRICS_API_INVALIDATE && env.BLYRICS_API_REFRESH_SECRET)

/**
 * Posts rebuilt shared payloads to the Worker, which keeps each one only when its version is newer
 * than what it holds. Resolves to whether the Worker accepted the batch.
 */
export async function pushRefresh(
	env: Env,
	items: readonly { videoId: string }[],
	body: string,
	timeoutMs: number
): Promise<boolean> {
	const target = env.BLYRICS_API_INVALIDATE
	const secret = env.BLYRICS_API_REFRESH_SECRET
	if (!target || !secret || items.length === 0) return false
	try {
		const res = await fetch(refreshUrl(target.url), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${secret}`,
			},
			body,
			signal: AbortSignal.timeout(timeoutMs),
		})
		if (!res.ok) log.warn("refresh rejected", { status: res.status, count: items.length })
		return res.ok
	} catch (err) {
		log.warn("refresh failed", { error: (err as Error).message, count: items.length })
		return false
	}
}
