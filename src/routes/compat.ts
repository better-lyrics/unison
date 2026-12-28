import { aiFlag } from "@/db/ai-songs"
import { findBySongArtist, findByVideoId } from "@/db/lyrics"
import type { Env, LyricsRow } from "@/types"
import { Elysia, t } from "elysia"

const toCompat = (row: LyricsRow) => ({
	lyrics: row.lyrics,
	format: row.format,
	isrc: row.isrc || undefined,
	...aiFlag(row.ai_generated),
})

export const compatRoutes = (env: Env) =>
	new Elysia().decorate("env", env).get(
		"/getLyrics",
		async ({ query, env, status }) => {
			// Try videoId first
			if (query.v) {
				const result = await findByVideoId(env, query.v)
				if (!result) {
					return status(404, { error: "Not found" })
				}
				return toCompat(result)
			}

			// Try song/artist (legacy support)
			const song = query.s || query.song
			const artist = query.a || query.artist
			if (song && artist) {
				const duration = query.d || query.duration ? Number(query.d || query.duration) : undefined
				const result = await findBySongArtist(env, song, artist, duration, query.album)
				if (!result) {
					return status(404, { error: "Not found" })
				}
				return toCompat(result)
			}

			return status(400, { error: "Missing parameters" })
		},
		{
			query: t.Object({
				v: t.Optional(t.String()),
				s: t.Optional(t.String()),
				song: t.Optional(t.String()),
				a: t.Optional(t.String()),
				artist: t.Optional(t.String()),
				album: t.Optional(t.String()),
				d: t.Optional(t.String()),
				duration: t.Optional(t.String()),
			}),
		}
	)
