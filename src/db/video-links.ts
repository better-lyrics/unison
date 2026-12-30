import { config } from "@/config"
import { invalidateCache, invalidateCacheForLyric } from "@/db/lyrics"
import { Logger } from "@/infra/logger"
import { cachedRecordingMatch } from "@/services/recording-match"
import { type SongSearch, findSongCandidate } from "@/services/song-search"
import type { Env } from "@/types"
import { type SongCandidate, getVideoDurationSeconds } from "@/utils/innertube"
import { isVideoId } from "@/utils/video-id"

const log = new Logger("db")

export type VideoLink = { videoId: string; isPrimary: boolean }

type LinkTarget = {
	id: number
	submitter_id: number | null
	video_id: string
	song: string
	artist: string
	duration: number
	deleted_at: number | null
}

export type LinkFailure =
	| "invalid_id"
	| "not_found"
	| "not_owner"
	| "unverifiable"
	| "duration_mismatch"
	| "cap_reached"

export type UnlinkFailure = "not_found" | "not_owner" | "cannot_unlink_primary"

export type LinkResult = { ok: true; videos: VideoLink[] } | { ok: false; reason: LinkFailure }
export type UnlinkResult = { ok: true; videos: VideoLink[] } | { ok: false; reason: UnlinkFailure }

export function isWithinDurationDelta(a: number, b: number): boolean {
	return Math.abs(a - b) <= config.videoLinking.durationDeltaSeconds
}

async function getLinkTarget(env: Env, lyricsId: number): Promise<LinkTarget | null> {
	return env.DB.prepare(
		"SELECT id, submitter_id, video_id, song, artist, duration, deleted_at FROM lyrics WHERE id = ?"
	)
		.bind(lyricsId)
		.first<LinkTarget>()
}

export async function listVideoLinks(env: Env, lyricsId: number): Promise<VideoLink[]> {
	const rows = await env.DB.prepare(
		`SELECT lvi.video_id, (lvi.video_id = l.video_id) AS is_primary
		 FROM lyrics_video_ids lvi
		 JOIN lyrics l ON l.id = lvi.lyrics_id
		 WHERE lvi.lyrics_id = ?
		 ORDER BY is_primary DESC, lvi.created_at ASC`
	)
		.bind(lyricsId)
		.all<{ video_id: string; is_primary: boolean }>()
	return rows.results.map((r) => ({ videoId: r.video_id, isPrimary: r.is_primary }))
}

export async function countVideoLinks(env: Env, lyricsId: number): Promise<number> {
	const row = await env.DB.prepare(
		"SELECT COUNT(*)::INTEGER AS count FROM lyrics_video_ids WHERE lyrics_id = ?"
	)
		.bind(lyricsId)
		.first<{ count: number }>()
	return row?.count ?? 0
}

async function isLinked(env: Env, lyricsId: number, videoId: string): Promise<boolean> {
	const row = await env.DB.prepare(
		"SELECT 1 AS one FROM lyrics_video_ids WHERE lyrics_id = ? AND video_id = ?"
	)
		.bind(lyricsId, videoId)
		.first<{ one: number }>()
	return row !== null
}

async function logCachedMatch(env: Env, row: LinkTarget, hit: SongCandidate): Promise<void> {
	const match = await cachedRecordingMatch(env, { title: row.song, artist: row.artist }, hit)
	if (!match) return
	log.info("linked video recording match", {
		lyricsId: row.id,
		videoId: hit.videoId,
		level: match.level,
		score: match.score,
	})
}

type LinkDeps = {
	search?: SongSearch
	getDuration?: (videoId: string) => Promise<number | null>
}

export async function linkVideoForOwner(
	env: Env,
	lyricsId: number,
	userId: number,
	videoId: string,
	deps: LinkDeps = {}
): Promise<LinkResult> {
	if (!isVideoId(videoId)) return { ok: false, reason: "invalid_id" }

	const row = await getLinkTarget(env, lyricsId)
	if (!row || row.deleted_at !== null) return { ok: false, reason: "not_found" }
	if (row.submitter_id !== userId) return { ok: false, reason: "not_owner" }

	if (videoId === row.video_id || (await isLinked(env, lyricsId, videoId))) {
		return { ok: true, videos: await listVideoLinks(env, lyricsId) }
	}

	const hit = await findSongCandidate(env, row, videoId, deps.search)
	const candidateDuration =
		hit?.durationSeconds ?? (await (deps.getDuration ?? getVideoDurationSeconds)(videoId))
	if (candidateDuration === null) return { ok: false, reason: "unverifiable" }
	if (!isWithinDurationDelta(candidateDuration, row.duration)) {
		return { ok: false, reason: "duration_mismatch" }
	}

	const linked = await env.DB.transaction(async (tx) => {
		await tx.prepare("SELECT id FROM lyrics WHERE id = ? FOR UPDATE").bind(lyricsId).first()
		if (
			(await countVideoLinks({ ...env, DB: tx }, lyricsId)) >=
			config.videoLinking.maxVideosPerVariant
		) {
			return false
		}
		await tx
			.prepare(
				"INSERT INTO lyrics_video_ids (lyrics_id, video_id) VALUES (?, ?) ON CONFLICT DO NOTHING"
			)
			.bind(lyricsId, videoId)
			.run()
		return true
	})
	if (!linked) return { ok: false, reason: "cap_reached" }

	env.LOOKUP_PURGE?.enqueue([lyricsId])
	await invalidateCacheForLyric(env, lyricsId)
	if (hit) await logCachedMatch(env, row, hit)

	return { ok: true, videos: await listVideoLinks(env, lyricsId) }
}

export async function unlinkVideoForOwner(
	env: Env,
	lyricsId: number,
	userId: number,
	videoId: string
): Promise<UnlinkResult> {
	const row = await getLinkTarget(env, lyricsId)
	if (!row || row.deleted_at !== null) return { ok: false, reason: "not_found" }
	if (row.submitter_id !== userId) return { ok: false, reason: "not_owner" }
	if (videoId === row.video_id) return { ok: false, reason: "cannot_unlink_primary" }

	await env.DB.prepare("DELETE FROM lyrics_video_ids WHERE lyrics_id = ? AND video_id = ?")
		.bind(lyricsId, videoId)
		.run()

	await invalidateCache(env, videoId)
	await invalidateCacheForLyric(env, lyricsId)

	return { ok: true, videos: await listVideoLinks(env, lyricsId) }
}
