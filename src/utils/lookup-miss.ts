import { config } from "@/config"
import type { Env, LyricsRow } from "@/types"
import { BLYRICS_API_KEY_HEADER } from "@/utils/blyrics-api-auth"
import { sha256Hex } from "@/utils/hash"
import { normalizeIsrc } from "@/utils/isrc"
import { normalizeSong } from "@/utils/normalize"
import { PROVIDER_SERVICES, type ProviderService } from "@/utils/provider-id"
import { isVideoId } from "@/utils/video-id"

type LookupQuery = Partial<Record<"v" | "isrc" | "song" | "artist" | ProviderService, string>>

/** On every cached miss, so one purge can clear them all. */
export const ALL_MISSES_TAG = "lyric-miss"

const videoTag = (videoId: string) => `${ALL_MISSES_TAG}-v-${videoId}`
const isrcTag = (isrc: string) => `${ALL_MISSES_TAG}-i-${isrc}`
const songTag = (songNorm: string) => `${ALL_MISSES_TAG}-s-${sha256Hex(songNorm).slice(0, 32)}`

/** The tags of every lookup that this lyric can answer. */
export function lyricTags(lyric: Pick<LyricsRow, "video_id" | "song_norm" | "isrc">): string[] {
	const tags = [songTag(lyric.song_norm)]
	if (isVideoId(lyric.video_id)) tags.push(videoTag(lyric.video_id))
	if (lyric.isrc) tags.push(isrcTag(lyric.isrc))
	return tags
}

/** Null when a lyric could later answer the lookup in a way that no tag covers. */
function missTags(env: Env, query: LookupQuery): string[] | null {
	if (query.v) return isVideoId(query.v) ? [videoTag(query.v)] : null
	if (PROVIDER_SERVICES.some((service) => query[service] !== undefined)) return null

	const isrc = query.isrc ? normalizeIsrc(query.isrc) : null
	if (isrc && env.BINILINK_LOOKUP_ENABLED) return null
	const tags = isrc ? [isrcTag(isrc)] : []
	if (query.song && query.artist) tags.push(songTag(normalizeSong(query.song)))
	return tags.length > 0 ? tags : null
}

// CORS echoes `origin`, so an answer to a cross-origin request fits only that origin.
const CALLER_HEADERS = ["x-key-id", "authorization", BLYRICS_API_KEY_HEADER, "origin"]

/** Headers that let Cloudflare, and no other cache, keep a miss until one of its tags is purged. */
export function cacheableMissHeaders(
	env: Env,
	headers: Record<string, string | undefined>,
	query: LookupQuery
): Record<string, string> {
	if (!env.LOOKUP_PURGE) return {}
	if (CALLER_HEADERS.some((name) => headers[name] !== undefined)) return {}
	if (headers["sec-fetch-site"] === "same-origin") return {}
	const tags = missTags(env, query)
	if (!tags) return {}
	return {
		"cache-control": "no-store",
		"cloudflare-cdn-cache-control": `public, max-age=${config.lookupMisses.edgeTtlSec}`,
		"cache-tag": [ALL_MISSES_TAG, ...tags].join(","),
	}
}
