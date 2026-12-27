import { config } from "@/config"
import { NOW_EPOCH } from "@/db/predicates"
import type { Env } from "@/types"

const MARKED = "COALESCE(override, labelled)"

// Uncorrelated IN so Postgres hashes the small marked set once per query.
export const aiSong = (videoIdColumn: string) =>
	`(${videoIdColumn} IN (SELECT video_id FROM song_ai_labels WHERE ${MARKED}))`

export const uncreditedSince = (videoIdColumn: string, at: string) =>
	`(${at} >= ${config.aiSongs.creditFrom} AND ${aiSong(videoIdColumn)})`

export const aiFlag = (marked: boolean | undefined): { aiGenerated?: true } =>
	marked ? { aiGenerated: true } : {}

/** A null label means YouTube gave no answer, so the stored one stays. Returns whether the mark flipped. */
export async function recordLabel(
	env: Env,
	videoId: string,
	labelled: boolean | null
): Promise<boolean> {
	const row = await env.DB.prepare(
		`WITH before AS (SELECT ${MARKED} AS marked FROM song_ai_labels WHERE video_id = ?)
		INSERT INTO song_ai_labels (video_id, labelled, checked_at)
		VALUES (?, COALESCE(?::BOOLEAN, FALSE), ${NOW_EPOCH})
		ON CONFLICT (video_id) DO UPDATE SET
			labelled = COALESCE(?::BOOLEAN, song_ai_labels.labelled),
			checked_at = EXCLUDED.checked_at
		RETURNING ${MARKED} <> COALESCE((SELECT marked FROM before), FALSE) AS changed`
	)
		.bind(videoId, videoId, labelled, labelled)
		.first<{ changed: boolean }>()
	return row?.changed ?? false
}

export async function setOverride(
	env: Env,
	videoId: string,
	override: boolean | null
): Promise<void> {
	await env.DB.prepare(
		`INSERT INTO song_ai_labels (video_id, override) VALUES (?, ?::BOOLEAN)
		ON CONFLICT (video_id) DO UPDATE SET override = EXCLUDED.override`
	)
		.bind(videoId, override)
		.run()
}

export async function videosToCheck(env: Env, limit: number): Promise<string[]> {
	const { results } = await env.DB.prepare(
		`SELECT v.video_id FROM (
			SELECT video_id, MAX(added) AS added FROM (
				SELECT video_id, created_at AS added FROM lyrics WHERE deleted_at IS NULL
				UNION ALL
				SELECT video_id, last_requested_at FROM requested_songs
			) known
			GROUP BY video_id
		) v
		LEFT JOIN song_ai_labels s ON s.video_id = v.video_id
		WHERE s.checked_at IS NULL OR s.checked_at < ${NOW_EPOCH} - ?
		ORDER BY s.checked_at NULLS FIRST, v.added DESC
		LIMIT ?`
	)
		.bind(config.aiSongs.recheckSec, limit)
		.all<{ video_id: string }>()
	return results.map((r) => r.video_id)
}

export async function markedVideos(env: Env): Promise<string[]> {
	const { results } = await env.DB.prepare(
		`SELECT video_id FROM song_ai_labels WHERE ${MARKED} ORDER BY video_id`
	).all<{ video_id: string }>()
	return results.map((r) => r.video_id)
}

export interface AiSongRow {
	videoId: string
	song: string | null
	artist: string | null
	labelled: boolean
	override: boolean | null
	lyrics: number
}

export async function listAiSongs(env: Env): Promise<AiSongRow[]> {
	const { results } = await env.DB.prepare(
		`SELECT s.video_id AS "videoId", s.labelled, s.override,
			COALESCE(MIN(l.song), MIN(rs.song)) AS song,
			COALESCE(MIN(l.artist), MIN(rs.artist)) AS artist,
			COUNT(l.id)::INTEGER AS lyrics
		FROM song_ai_labels s
		LEFT JOIN lyrics l ON l.video_id = s.video_id AND l.deleted_at IS NULL
		LEFT JOIN requested_songs rs ON rs.video_id = s.video_id
		WHERE s.labelled OR s.override IS NOT NULL
		GROUP BY s.video_id
		ORDER BY artist, song, s.video_id`
	).all<AiSongRow>()
	return results
}
