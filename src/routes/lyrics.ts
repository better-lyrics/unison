import { config } from "@/config"
import { getMySubmissions } from "@/db/feed"
import { parseFeedFilters } from "@/db/feed-filters"
import { getFulfillmentByLyricsId } from "@/db/fulfillments"
import { getRevisionBar, getRevisionBars, listSuggestionsForOwner } from "@/db/lyric-revisions"
import {
	type ServedVariant,
	findServedByVideoId,
	findVariantsByVideoId,
	getLyricsById,
	searchByQuery,
	searchBySongArtist,
	softDeleteLyrics,
	submitLyrics,
} from "@/db/lyrics"
import { getRanking } from "@/db/rankings"
import { keyAccount } from "@/db/users"
import { getUserVote, getUserVotesForIds } from "@/db/votes"
import { Logger } from "@/infra/logger"
import { resyncVoteCounts } from "@/jobs/resync-vote-counts"
import { toFeedResponse } from "@/routes/feed"
import { toResponse, toSearchResponse } from "@/routes/lyrics.transformers"
import { buildSealMarks, peopleIds, resolveActors } from "@/routes/marks"
import { lyricResponse } from "@/services/served-lyric"
import { findLyricsByTrack } from "@/services/track-lookup"
import type { Env, LyricsResponse, LyricsRow, LyricsSubmission } from "@/types"
import { ALBUM_HINT, isValidAlbum } from "@/utils/album"
import { eitherAuth } from "@/utils/either-auth"
import { ErrorCode, buildError } from "@/utils/errors"
import { ISRC_HINT, normalizeIsrc } from "@/utils/isrc"
import { normalizeLanguage } from "@/utils/language-code"
import { lyricEtag, matchesEtag } from "@/utils/lyric-etag"
import { PROVIDER_ID_HINT, readProviderIds } from "@/utils/provider-id"
import { isRankingVideoId } from "@/utils/provider-ranking"
import { readRateLimit } from "@/utils/read-rate-limit"
import { bearerSession } from "@/utils/session"
import { validateLyricContent } from "@/utils/validate-lyrics"
import { VIDEO_ID_HINT, videoIdFromInput } from "@/utils/video-id"
import { Elysia, t } from "elysia"

const log = new Logger("app")

// Covers provider entries too: owning a live lyric for a video voids the key's downvotes on its providers.
const resyncDownvotedLater = (env: Env, userId: number) =>
	resyncVoteCounts(env, { downvotedBy: userId }).catch((err) =>
		log.error("rival downvote refresh failed", { userId, error: String(err) })
	)

function parseDuration(raw: string | undefined): number | undefined {
	if (!raw) return undefined
	const n = Number(raw)
	if (!Number.isFinite(n)) return undefined
	const rounded = Math.round(n)
	if (rounded < config.validation.duration.min || rounded > config.validation.duration.max) {
		return undefined
	}
	return rounded
}

export const lyricsRoutes = (env: Env) =>
	new Elysia({ prefix: "/lyrics" })
		.decorate("env", env)
		.use(readRateLimit)
		.derive({ as: "scoped" }, async ({ headers, env, request }) => {
			// Key ids are public, so x-key-id alone only steers what is served (the caller's own lyric,
			// the exploration bucket). Anything that reveals a key's votes needs the session bearer,
			// which wins when both are sent.
			const lookup =
				request.method === "GET" && /^\/lyrics(?:\/\d+)?\/?$/.test(new URL(request.url).pathname)
			const bearer = await bearerSession(env, headers.authorization, lookup ? "lyrics" : "unison")
			const keyId = bearer.keyId ?? headers["x-key-id"] ?? null
			if (!keyId) {
				return {
					lyricsKeyUserId: null as number | null,
					lyricsBearerUserId: null as number | null,
					lyricsKeyId: null as string | null,
					lyricsKeyFresh: false,
					lyricsSessionInvalid: bearer.invalid,
				}
			}
			const account = await keyAccount(env, keyId)
			const userId = account?.id ?? null
			return {
				lyricsKeyUserId: userId,
				lyricsBearerUserId: bearer.keyId ? userId : null,
				lyricsKeyId: keyId,
				lyricsKeyFresh: account?.freshUntil != null,
				lyricsSessionInvalid: bearer.invalid,
			}
		})
		.get(
			"/",
			async ({
				query,
				headers,
				env,
				lyricsBearerUserId,
				lyricsKeyId,
				lyricsKeyFresh,
				lyricsSessionInvalid,
				set,
				status,
			}) => {
				// CORS sends `vary: *`, which Cloudflare never caches; the allowed origin still varies.
				set.headers.vary = "Origin"
				const withEtag = <T extends LyricsResponse>(data: T) => {
					const etag = lyricEtag(data)
					set.headers.etag = etag
					set.headers["cache-control"] = "no-store"
					if (matchesEtag(headers["if-none-match"], etag)) {
						// A 304 carries the Vary of the 200 it stands for, and the compressor skips empty bodies.
						set.headers.vary = "Origin, Accept-Encoding"
						return new Response(null, { status: 304, headers: { etag } })
					}
					return { success: true, data }
				}
				if (query.v && query.ranking === "1") {
					if (!isRankingVideoId(query.v)) {
						return status(400, buildError(ErrorCode.INVALID_ID, { hint: VIDEO_ID_HINT }))
					}
					set.headers["cache-control"] = "no-store"
					// Only ranking-aware clients send ranking=1, and they renew a session on 401. Other
					// reads fall back to anonymous, so a stale session in the web app keeps working.
					if (lyricsSessionInvalid) return status(401, buildError(ErrorCode.SESSION_INVALID))
					const explore = query.explore === "client" ? "client" : "server"
					const [served, ranking] = await Promise.all([
						findServedByVideoId(env, query.v, lyricsKeyId, lyricsKeyFresh, { explore }),
						getRanking(env, query.v, lyricsBearerUserId),
					])
					// An omitted vote is unknown. An authenticated null clears a vote on the client.
					const withVote = async (row: LyricsRow, variant: ServedVariant) => ({
						...(await lyricResponse(env, row)),
						userVote: lyricsBearerUserId
							? await getUserVote(env, row.id, lyricsBearerUserId)
							: undefined,
						variant,
					})
					return {
						success: true,
						data: served ? await withVote(served.row, served.variant) : null,
						ranking,
						...(served?.challenger
							? { challenger: await withVote(served.challenger, "explore") }
							: {}),
					}
				}
				if (query.v) {
					const served = await findServedByVideoId(env, query.v, lyricsKeyId, lyricsKeyFresh)
					if (!served) {
						return status(404, buildError(ErrorCode.NOT_FOUND))
					}
					const result = served.row
					const [userVote, fulfilled] = await Promise.all([
						lyricsBearerUserId
							? getUserVote(env, result.id, lyricsBearerUserId)
							: Promise.resolve(undefined),
						getFulfillmentByLyricsId(env, result.id),
					])
					const marks = await buildSealMarks(env, [result])
					const actors = await resolveActors(env, peopleIds([result]))
					return withEtag({
						...toResponse(result, fulfilled, marks.get(result.id), actors),
						userVote,
						variant: served.variant,
					})
				}

				const hasOtherLookup = query.isrc !== undefined || Boolean(query.song && query.artist)
				const { ids: providerIds, malformed } = readProviderIds(query)
				if (malformed && providerIds.length === 0 && !hasOtherLookup) {
					return status(400, buildError(ErrorCode.INVALID_ID, { hint: PROVIDER_ID_HINT }))
				}

				if (hasOtherLookup || providerIds.length > 0) {
					const match = await findLyricsByTrack(env, {
						isrc: query.isrc,
						providerIds,
						song: query.song,
						artist: query.artist,
						album: query.album,
						duration: parseDuration(query.duration),
					})
					if (match.kind === "pending") {
						set.headers["retry-after"] = String(match.retryAfterSec)
						return status(503, buildError(ErrorCode.LOOKUP_PENDING))
					}
					if (match.kind === "none") {
						return status(404, buildError(ErrorCode.NOT_FOUND))
					}
					const result = match.row
					const [userVote, fulfilled] = await Promise.all([
						lyricsBearerUserId
							? getUserVote(env, result.id, lyricsBearerUserId)
							: Promise.resolve(null),
						getFulfillmentByLyricsId(env, result.id),
					])
					const marks = await buildSealMarks(env, [result])
					const actors = await resolveActors(env, peopleIds([result]))
					return withEtag({
						...toResponse(result, fulfilled, marks.get(result.id), actors),
						userVote,
						matchedBy: match.matchedBy,
					})
				}

				return status(400, buildError(ErrorCode.MISSING_QUERY))
			},
			{
				query: t.Object({
					v: t.Optional(t.String()),
					ranking: t.Optional(t.String()),
					explore: t.Optional(t.String()),
					isrc: t.Optional(t.String()),
					spotify: t.Optional(t.String()),
					apple_music: t.Optional(t.String()),
					tidal: t.Optional(t.String()),
					song: t.Optional(t.String()),
					artist: t.Optional(t.String()),
					album: t.Optional(t.String()),
					duration: t.Optional(t.String()),
				}),
			}
		)
		.get(
			"/search",
			async ({ query, env, status }) => {
				const limit = Math.min(
					Math.max(1, query.limit ? Number(query.limit) : config.search.defaultLimit),
					config.search.maxLimit
				)

				if (query.q) {
					const results = await searchByQuery(env, query.q, limit)
					log.info("query search", {
						query_length: query.q.length,
						result_count: results.length,
						top_tier: results[0]?.tier,
						top_match_score: results[0]?.match_score,
					})
					const marks = await buildSealMarks(env, results)
					const actors = await resolveActors(
						env,
						results.map((r) => r.submitter_id)
					)
					return {
						success: true,
						data: results.map((row) =>
							toSearchResponse(
								row,
								marks.get(row.id),
								row.submitter_id != null ? actors.get(row.submitter_id) : undefined
							)
						),
					}
				}

				if (query.song && query.artist) {
					const duration = parseDuration(query.duration)
					const results = await searchBySongArtist(
						env,
						query.song,
						query.artist,
						duration,
						query.album,
						limit
					)
					const marks = await buildSealMarks(env, results)
					const actors = await resolveActors(env, peopleIds(results))
					return {
						success: true,
						data: results.map((row) => toResponse(row, undefined, marks.get(row.id), actors)),
					}
				}

				return status(
					400,
					buildError(ErrorCode.MISSING_QUERY, {
						hint: "Provide 'q' for fuzzy search, or both 'song' and 'artist' for exact match.",
					})
				)
			},
			{
				query: t.Object({
					q: t.Optional(t.String()),
					song: t.Optional(t.String()),
					artist: t.Optional(t.String()),
					album: t.Optional(t.String()),
					duration: t.Optional(t.String()),
					limit: t.Optional(t.String()),
				}),
			}
		)
		.get(
			"/variants/:videoId",
			async ({ params, query, env, lyricsBearerUserId, status }) => {
				const parsed = query.limit ? Number(query.limit) : 10
				const limit = Math.min(Math.max(1, Number.isNaN(parsed) ? 10 : parsed), 50)
				const results = await findVariantsByVideoId(env, params.videoId, limit, lyricsBearerUserId)
				if (results.length === 0) {
					return status(
						404,
						buildError(ErrorCode.NOT_FOUND, {
							error: "No lyrics found for this video",
						})
					)
				}
				const votesMap = lyricsBearerUserId
					? await getUserVotesForIds(
							env,
							results.map((r) => r.id),
							lyricsBearerUserId
						)
					: null
				const marks = await buildSealMarks(env, results)
				const actors = await resolveActors(env, peopleIds(results))
				return {
					success: true,
					data: results.map((row) => ({
						...toResponse(row, undefined, marks.get(row.id), actors),
						userVote: votesMap?.get(row.id) ?? null,
					})),
				}
			},
			{
				params: t.Object({ videoId: t.String() }),
				query: t.Object({
					limit: t.Optional(t.String()),
				}),
			}
		)
		.get(
			"/mine",
			async ({ query, env, lyricsKeyUserId, status }) => {
				if (!lyricsKeyUserId) {
					return status(401, buildError(ErrorCode.AUTH_REQUIRED))
				}

				const parsed = query.limit ? Number(query.limit) : 20
				const limit = Math.min(Math.max(1, Number.isNaN(parsed) ? 20 : parsed), 50)

				const parsedCursor = query.cursor ? Number(query.cursor) : 0
				const offset = Number.isFinite(parsedCursor) ? Math.floor(Math.max(0, parsedCursor)) : 0

				const filters = parseFeedFilters(query)

				const items = await getMySubmissions(env, lyricsKeyUserId, limit, offset, filters)

				const votesMap = await getUserVotesForIds(
					env,
					items.map((i) => i.id),
					lyricsKeyUserId
				)
				const marks = await buildSealMarks(env, items)
				const revisions = await getRevisionBars(env.DB, items)

				const nextCursor = items.length === limit ? offset + items.length : undefined

				return {
					success: true,
					data: items.map((item) => ({
						...toFeedResponse(item, marks.get(item.id)),
						userVote: votesMap.get(item.id) ?? null,
						revision: revisions.get(item.id),
					})),
					nextCursor,
				}
			},
			{
				query: t.Object({
					limit: t.Optional(t.String()),
					cursor: t.Optional(t.String()),
					sort: t.Optional(t.String()),
					sortDir: t.Optional(t.String()),
					syncType: t.Optional(t.String()),
					format: t.Optional(t.String()),
					tier: t.Optional(t.String()),
					language: t.Optional(t.String()),
				}),
			}
		)
		.get("/mine/suggestions", async ({ env, lyricsBearerUserId, status }) => {
			if (!lyricsBearerUserId) {
				return status(401, buildError(ErrorCode.AUTH_REQUIRED))
			}
			return {
				success: true,
				data: await listSuggestionsForOwner(
					env.DB,
					lyricsBearerUserId,
					config.revisions.suggestionInboxLimit
				),
			}
		})
		.get(
			"/:id",
			async ({ params, env, lyricsBearerUserId, status }) => {
				const id = Number(params.id)
				if (Number.isNaN(id)) {
					return status(400, buildError(ErrorCode.INVALID_ID))
				}

				const result = await getLyricsById(env, id, lyricsBearerUserId)
				if (!result) {
					return status(404, buildError(ErrorCode.NOT_FOUND))
				}

				const [userVote, fulfilled, revision] = await Promise.all([
					lyricsBearerUserId
						? getUserVote(env, result.id, lyricsBearerUserId)
						: Promise.resolve(undefined),
					getFulfillmentByLyricsId(env, result.id),
					getRevisionBar(env.DB, result, lyricsBearerUserId),
				])
				const marks = await buildSealMarks(env, [result])
				const actors = await resolveActors(env, peopleIds([result]))
				return {
					success: true,
					data: {
						...toResponse(result, fulfilled, marks.get(result.id), actors),
						userVote,
						revision,
					},
				}
			},
			{
				params: t.Object({ id: t.String() }),
			}
		)
		.use(eitherAuth)
		.post("/submit", async ({ env, keyId, userId, body, set, status }) => {
			const { success } = await env.RATE_LIMITER.limit({ key: keyId })
			if (!success) {
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			}

			const p = body
			if (
				typeof p.videoId !== "string" ||
				!p.videoId ||
				typeof p.song !== "string" ||
				!p.song ||
				typeof p.artist !== "string" ||
				!p.artist ||
				typeof p.duration !== "number" ||
				typeof p.lyrics !== "string" ||
				!p.lyrics ||
				typeof p.format !== "string" ||
				!["ttml", "lrc", "plain"].includes(p.format)
			) {
				return status(400, buildError(ErrorCode.INVALID_PAYLOAD))
			}

			if ((p.song as string).length > config.validation.song.maxLength) {
				return status(400, buildError(ErrorCode.SONG_TOO_LONG))
			}
			if ((p.artist as string).length > config.validation.artist.maxLength) {
				return status(400, buildError(ErrorCode.ARTIST_TOO_LONG))
			}
			if (typeof p.album === "string" && !isValidAlbum(p.album.trim())) {
				return status(400, buildError(ErrorCode.INVALID_PAYLOAD, { hint: ALBUM_HINT }))
			}
			if (
				(p.duration as number) < config.validation.duration.min ||
				(p.duration as number) > config.validation.duration.max
			) {
				return status(400, buildError(ErrorCode.INVALID_DURATION))
			}

			const videoId = videoIdFromInput(p.videoId as string)
			if (!videoId) {
				return status(
					400,
					buildError(ErrorCode.INVALID_PAYLOAD, { error: "Invalid video ID", hint: VIDEO_ID_HINT })
				)
			}
			if (p.isrc !== undefined && p.isrc !== null && typeof p.isrc !== "string") {
				return status(
					400,
					buildError(ErrorCode.INVALID_PAYLOAD, { error: "Invalid ISRC", hint: ISRC_HINT })
				)
			}
			const rawIsrc = typeof p.isrc === "string" ? p.isrc.trim() : ""
			const isrc = rawIsrc ? normalizeIsrc(rawIsrc) : undefined
			if (isrc === null) {
				return status(
					400,
					buildError(ErrorCode.INVALID_PAYLOAD, { error: "Invalid ISRC", hint: ISRC_HINT })
				)
			}

			const validated = validateLyricContent(
				p.lyrics as string,
				p.format as "ttml" | "lrc" | "plain"
			)
			if (!validated.ok) {
				return status(
					400,
					buildError(validated.code, validated.hint ? { hint: validated.hint } : undefined)
				)
			}

			const submission: LyricsSubmission = {
				videoId,
				song: p.song as string,
				artist: p.artist as string,
				album: typeof p.album === "string" ? p.album : undefined,
				isrc,
				duration: p.duration as number,
				lyrics: validated.lyrics,
				format: validated.format,
				language:
					typeof p.language === "string" ? (normalizeLanguage(p.language) ?? undefined) : undefined,
				syncType: validated.syncType,
			}

			const result = await submitLyrics(env, submission, userId)

			if (result.refused === "new_key_limit") {
				const now = Math.floor(Date.now() / 1000)
				set.headers["retry-after"] = String(Math.max(1, (result.heldUntil ?? now) - now))
				return status(429, buildError(ErrorCode.NEW_KEY_UPLOAD_LIMIT))
			}
			if (!result.created) {
				return status(409, buildError(ErrorCode.VARIANT_CAP_REACHED))
			}
			resyncDownvotedLater(env, userId)

			return status(201, {
				success: true,
				data: result,
			})
		})
		.delete(
			"/:id",
			async ({ params, env, userId, status }) => {
				const id = Number(params.id)
				if (Number.isNaN(id)) {
					return status(400, buildError(ErrorCode.INVALID_ID))
				}

				const result = await softDeleteLyrics(env, id, userId, "submitter")

				if (result.deleted) {
					resyncDownvotedLater(env, userId)
					return { success: true }
				}
				if (result.reason === "forbidden") {
					return status(403, buildError(ErrorCode.NOT_OWNER))
				}
				return status(404, buildError(ErrorCode.NOT_FOUND))
			},
			{ params: t.Object({ id: t.String() }) }
		)
