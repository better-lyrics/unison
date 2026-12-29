import { config } from "@/config"
import { aiSong } from "@/db/ai-songs"
import { approvedMetadata } from "@/db/approved-metadata"
import { awardPenaltyXp } from "@/db/contribution-events"
import { evictFeedCaches } from "@/db/feed"
import { recordFulfillment } from "@/db/fulfillments"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import {
	AUTO_HIDE_PREDICATE,
	AUTO_HIDE_WITH_SUBMITTER,
	BANNED_WITH_SUBMITTER,
	OWNER_HIDE_WITH_SUBMITTER,
	PROVEN_EXPR_JOINED,
	RANKING_EXPR,
	RANKING_EXPR_JOINED,
	RANKING_EXPR_VARIANT,
	editorsSql,
	freshKeyUntil,
	fuzzyCandidates,
	heldBySubmitter,
	heldUntil,
	ownedOrPublic,
	readableBy,
	videoServesExpr,
} from "@/db/predicates"
import { closeOpenCasesForDeletedLyric, lockLyricCases } from "@/db/report-cases"
import { updateReputations } from "@/db/reputation"
import { notifyLyricsInvalidated } from "@/infra/blyrics-api"
import { type D1Compat, LOCK_NAMESPACE, advisoryXactLockIds, reusePlan } from "@/infra/database"
import { Logger } from "@/infra/logger"
import type { Env, LyricsRow, LyricsSearchResult, LyricsSubmission } from "@/types"
import { compress, decompress, isCompressed } from "@/utils/compression"
import { DETECTOR_VERSION, detectLanguage } from "@/utils/detect-language"
import {
	allowedSyncTiers,
	epsilonForTier,
	hashBucket,
	hashSeed,
	selectArm,
} from "@/utils/exploration"
import { extractPlainText } from "@/utils/extract-text"
import { sha256Hex } from "@/utils/hash"
import { normalizeIsrc } from "@/utils/isrc"
import {
	creditSharesArtist,
	normalize,
	normalizeAlbum,
	normalizeArtist,
	normalizeSong,
} from "@/utils/normalize"

const log = new Logger("db")
const cacheLog = new Logger("cache")
const exploreLog = new Logger("explore")

// Listed because no lookup reads `lyrics_text_search`, which is nearly half the size of the lyrics.
const LYRIC_COLUMNS = `l.id, l.video_id, l.song, l.artist, l.album, l.isrc, l.duration,
		l.song_norm, l.artist_norm, l.album_norm, l.lyrics, l.format, l.language, l.sync_type,
		l.score, l.upvotes, l.downvotes, l.effective_score, l.vote_count, l.diversity_bonus,
		l.confidence, l.score_updated_at, l.created_at, l.updated_at, l.submitter_id,
		l.deleted_at, l.deleted_by_user_id, l.deleted_by_role, l.deletion_reason,
		l.committee_approved_at, l.committee_approved_by`

const LYRICS_WITH_SUBMITTER = `
	SELECT ${LYRIC_COLUMNS}, u.key_id AS submitter_key_id, u.reputation AS submitter_reputation,
		u.nickname AS submitter_nickname,
		${OWNER_HIDE_WITH_SUBMITTER} AS hidden,
		${heldUntil("l.", "u")} AS held_until,
		${aiSong("l.video_id")} AS ai_generated,
		(SELECT array_agg(e.author_id ORDER BY e.last_at DESC, e.author_id)
			FROM (${editorsSql("l")} ORDER BY last_at DESC, author_id LIMIT ${config.revisions.editorCreditLimit}) e
		) AS editor_ids
	FROM lyrics l
	LEFT JOIN users u ON l.submitter_id = u.id
`

const LYRIC_BY_ID = reusePlan(`${LYRICS_WITH_SUBMITTER} WHERE l.id = ?`)
const SUBMITTER_BY_ID = reusePlan("SELECT reputation, nickname FROM users WHERE id = ?")

async function hydrateSubmitter(env: Env, row: LyricsRow): Promise<void> {
	if (row.submitter_id == null) return
	const user = await env.DB.prepare(SUBMITTER_BY_ID)
		.bind(row.submitter_id)
		.first<{ reputation: number; nickname: string | null }>()
	if (user) {
		row.submitter_reputation = user.reputation
		row.submitter_nickname = user.nickname
	}
}

export const primaryCacheKey = (videoId: string) => `v:${videoId}`

const SERVABLE_FOR_VIDEO = `${videoServesExpr("l.")} AND l.deleted_at IS NULL AND NOT ${AUTO_HIDE_WITH_SUBMITTER}`
const OWN_FOR_VIDEO = `${videoServesExpr("l.")} AND l.deleted_at IS NULL AND NOT ${OWNER_HIDE_WITH_SUBMITTER}`
const PRIMARY_ORDER = `ORDER BY (CASE WHEN ${PROVEN_EXPR_JOINED} THEN 1 ELSE 0 END) DESC, ${RANKING_EXPR_VARIANT} DESC`
const PRIMARY_FOR_VIDEO = reusePlan(
	`${LYRICS_WITH_SUBMITTER} WHERE ${SERVABLE_FOR_VIDEO} ${PRIMARY_ORDER} LIMIT 1`
)
const OWN_VARIANT_FOR_VIDEO = reusePlan(
	`${LYRICS_WITH_SUBMITTER} WHERE ${OWN_FOR_VIDEO} AND u.key_id = ? ${PRIMARY_ORDER} LIMIT 1`
)
const PROVEN_FIRST = `(CASE WHEN ${PROVEN_EXPR_JOINED} THEN 1 ELSE 0 END) DESC, ${RANKING_EXPR_JOINED} DESC`
const BEST_FOR_ISRC = reusePlan(
	`${LYRICS_WITH_SUBMITTER}
	WHERE l.isrc = ? AND l.deleted_at IS NULL AND NOT ${AUTO_HIDE_WITH_SUBMITTER}
	ORDER BY ${PROVEN_FIRST}
	LIMIT 1`
)

async function readCachedPrimary(env: Env, videoId: string): Promise<LyricsRow | null> {
	const cached = await env.CACHE.get(primaryCacheKey(videoId))
	if (!cached) return null
	try {
		const row = JSON.parse(cached) as LyricsRow
		if (isCompressed(row.lyrics)) {
			row.lyrics = await decompress(row.lyrics)
		}
		return row
	} catch {
		cacheLog.warn("corrupt entry, evicting", { key: primaryCacheKey(videoId) })
		await env.CACHE.delete(primaryCacheKey(videoId))
		return null
	}
}

async function getPrimary(env: Env, videoId: string): Promise<LyricsRow | null> {
	const cached = await readCachedPrimary(env, videoId)
	if (cached) {
		await hydrateSubmitter(env, cached)
		cacheLog.debug("hit", { key: primaryCacheKey(videoId) })
		return cached
	}

	cacheLog.debug("miss", { key: primaryCacheKey(videoId) })
	const result = await env.DB.prepare(PRIMARY_FOR_VIDEO).bind(videoId, videoId).first<LyricsRow>()

	if (result) {
		await cacheResult(env, result, videoId)
		if (isCompressed(result.lyrics)) {
			result.lyrics = await decompress(result.lyrics)
		}
		log.debug("found by videoId", { videoId, id: result.id })
	} else {
		log.debug("not found by videoId", { videoId })
	}

	return result
}

export async function findEligibleChallengers(
	env: Env,
	videoId: string,
	primary: LyricsRow
): Promise<LyricsRow[]> {
	const tiers = [...allowedSyncTiers(primary.sync_type)]
	const tierPlaceholders = tiers.map(() => "?").join(", ")

	const results = await env.DB.prepare(
		`
		${LYRICS_WITH_SUBMITTER}
		WHERE ${videoServesExpr("l.")}
			AND l.deleted_at IS NULL
			AND l.id <> ?
			AND NOT ${AUTO_HIDE_WITH_SUBMITTER}
			AND l.reputation_penalized = FALSE
			AND COALESCE(u.reputation, 0) >= ?
			AND l.sync_type IN (${tierPlaceholders})
			AND l.vote_count < ?
			AND (SELECT COUNT(*) FROM reports r WHERE r.lyrics_id = l.id) < ?
		ORDER BY l.vote_count ASC, l.created_at ASC, l.id ASC
		LIMIT ?
		`
	)
		.bind(
			videoId,
			videoId,
			primary.id,
			config.exploration.minSubmitterReputation,
			...tiers,
			config.exploration.coldMaxVotes,
			config.moderation.reportsThreshold,
			config.exploration.maxChallengers + 1
		)
		.all<LyricsRow>()

	let rows = results.results
	if (rows.length > config.exploration.maxChallengers) {
		exploreLog.info("explore.pool_capped", {
			videoId,
			cap: config.exploration.maxChallengers,
		})
		rows = rows.slice(0, config.exploration.maxChallengers)
	}

	for (const row of rows) {
		if (isCompressed(row.lyrics)) {
			row.lyrics = await decompress(row.lyrics)
		}
	}

	return rows
}

async function findOwnVariant(env: Env, videoId: string, keyId: string): Promise<LyricsRow | null> {
	const row = await env.DB.prepare(OWN_VARIANT_FOR_VIDEO)
		.bind(videoId, videoId, keyId)
		.first<LyricsRow>()
	if (row && isCompressed(row.lyrics)) {
		row.lyrics = await decompress(row.lyrics)
	}
	return row
}

/** Which lyric a video lookup served: the one everyone gets, the caller's own, or an exploration arm. */
export type ServedVariant = "primary" | "own" | "explore"

export async function findByVideoId(
	env: Env,
	videoId: string,
	keyId: string | null = null,
	keyFresh = false
): Promise<LyricsRow | null> {
	return (await findServedByVideoId(env, videoId, keyId, keyFresh))?.row ?? null
}

export async function findServedByVideoId(
	env: Env,
	videoId: string,
	keyId: string | null = null,
	keyFresh = false
): Promise<{ row: LyricsRow; variant: ServedVariant } | null> {
	const primary = await getPrimary(env, videoId)
	if (!primary) {
		const own = keyId && keyFresh ? await findOwnVariant(env, videoId, keyId) : null
		return own ? { row: own, variant: "own" } : null
	}
	const served = { row: primary, variant: "primary" as ServedVariant }
	if (!keyId || primary.submitter_key_id === keyId) return served

	const own = await findOwnVariant(env, videoId, keyId)
	if (own) return { row: own, variant: "own" }
	if (!config.exploration.enabled) return served

	const bucket = hashBucket(keyId, videoId)
	const eps = epsilonForTier(primary.confidence)
	if (bucket >= eps) return served

	const challengers = await findEligibleChallengers(env, videoId, primary)
	if (challengers.length === 0) return served

	const arm = selectArm(challengers, hashSeed(keyId, videoId))
	exploreLog.info("explore.serve", {
		videoId,
		incumbentId: primary.id,
		incumbentConfidence: primary.confidence,
		eps,
		bucket,
		armId: arm.id,
		armVoteCount: arm.vote_count,
		poolSize: challengers.length,
	})
	return { row: arm, variant: "explore" }
}

const VARIANTS_FOR_VIDEO = `${videoServesExpr("l.")} AND l.deleted_at IS NULL AND NOT ${BANNED_WITH_SUBMITTER}
	AND (NOT ${heldBySubmitter("l.", "u")} OR l.submitter_id = ?)`

export async function findVariantsByVideoId(
	env: Env,
	videoId: string,
	limit: number,
	viewerId: number | null = null
): Promise<LyricsRow[]> {
	const results = await env.DB.prepare(
		`
		${LYRICS_WITH_SUBMITTER}
		WHERE ${VARIANTS_FOR_VIDEO}
		ORDER BY ${RANKING_EXPR_VARIANT} DESC
		LIMIT ?
		`
	)
		.bind(videoId, videoId, viewerId, limit)
		.all<LyricsRow>()

	for (const row of results.results) {
		if (isCompressed(row.lyrics)) {
			row.lyrics = await decompress(row.lyrics)
		}
	}

	return results.results
}

export async function countVariantsByVideoId(env: Env, videoId: string): Promise<number> {
	const row = await env.DB.prepare(
		`SELECT COUNT(*) AS n FROM lyrics l
		LEFT JOIN users u ON l.submitter_id = u.id
		WHERE ${VARIANTS_FOR_VIDEO}`
	)
		.bind(videoId, videoId, null)
		.first<{ n: number | string }>()
	return Number(row?.n ?? 0)
}

const songMatchSql = (order: string) => {
	const build = (byDuration: boolean, byAlbum: boolean) =>
		reusePlan(`SELECT l.id, l.artist FROM lyrics l
		LEFT JOIN users u ON l.submitter_id = u.id
		WHERE l.song_norm = ? AND l.deleted_at IS NULL AND NOT ${AUTO_HIDE_WITH_SUBMITTER}
			${byDuration ? "AND ABS(l.duration - ?) <= ?" : ""}
		ORDER BY (l.artist_norm = ?) DESC,
			${byAlbum ? "(CASE WHEN l.album_norm = ? THEN 1 ELSE 0 END) DESC," : ""} ${order}`)
	return {
		plain: build(false, false),
		duration: build(true, false),
		album: build(false, true),
		durationAndAlbum: build(true, true),
	}
}

const BEST_SONG_MATCH = songMatchSql(PROVEN_FIRST)
const SONG_SEARCH_MATCHES = songMatchSql(`${aiSong("l.video_id")}, ${RANKING_EXPR_JOINED} DESC`)

// SQL cannot split credit names the way normalize.ts does, so the artist check runs on the candidates.
async function songArtistMatches(
	env: Env,
	song: string,
	artist: string,
	duration: number | undefined,
	album: string | undefined,
	sql: ReturnType<typeof songMatchSql>
): Promise<number[]> {
	const params: (string | number)[] = [normalizeSong(song)]
	if (duration !== undefined) params.push(duration, config.matching.durationTolerance)
	params.push(normalizeArtist(artist))
	if (album) params.push(normalize(album))

	const byAlbum = album ? sql.album : sql.plain
	const byDuration = album ? sql.durationAndAlbum : sql.duration
	const { results } = await env.DB.prepare(duration === undefined ? byAlbum : byDuration)
		.bind(...params)
		.all<{ id: number; artist: string }>()

	return results.filter((row) => creditSharesArtist(row.artist, artist)).map((row) => row.id)
}

export async function findBySongArtist(
	env: Env,
	song: string,
	artist: string,
	duration?: number,
	album?: string
): Promise<LyricsRow | null> {
	const [id] = await songArtistMatches(env, song, artist, duration, album, BEST_SONG_MATCH)
	if (id === undefined) return null

	const result = await env.DB.prepare(LYRIC_BY_ID).bind(id).first<LyricsRow>()

	if (result && isCompressed(result.lyrics)) {
		result.lyrics = await decompress(result.lyrics)
	}

	return result
}

export async function findByIsrc(env: Env, isrc: string): Promise<LyricsRow | null> {
	const normalized = normalizeIsrc(isrc)
	if (!normalized) return null

	const result = await env.DB.prepare(BEST_FOR_ISRC).bind(normalized).first<LyricsRow>()

	if (result && isCompressed(result.lyrics)) {
		result.lyrics = await decompress(result.lyrics)
	}

	return result
}

export async function submitLyrics(
	env: Env,
	submission: LyricsSubmission,
	submitterId: number
): Promise<{
	id: number
	created: boolean
	refused?: "variant_cap" | "new_key_limit"
	heldUntil?: number
}> {
	const compressedLyrics = await compress(submission.lyrics)
	const plainText = extractPlainText(submission.lyrics, submission.format)

	// Check per-user-per-video variant cap
	const variantCount = await env.DB.prepare(
		`SELECT COUNT(*)::INTEGER AS count FROM lyrics
			WHERE video_id = ? AND submitter_id = ?
				AND (deleted_at IS NULL OR reputation_penalized = TRUE)`
	)
		.bind(submission.videoId, submitterId)
		.first<{ count: number }>()

	if (variantCount && variantCount.count >= config.submission.maxVariantsPerUserPerVideo) {
		log.info("variant cap reached", {
			videoId: submission.videoId,
			submitter_id: submitterId,
			count: variantCount.count,
		})
		return { id: -1, created: false, refused: "variant_cap" }
	}

	const approved = await approvedMetadata(env, submission.videoId)
	const song = approved?.song ?? submission.song.trim()
	const artist = approved?.artist ?? submission.artist.trim()
	const album = approved ? approved.album : submission.album?.trim() || null
	const songNorm = normalizeSong(song)
	const artistNorm = normalizeArtist(artist)
	const albumNorm = normalizeAlbum(album)

	let language: string | null
	let languageSource: "submitter" | "detector"
	let languageDetectorVersion: number | null
	let languageDetectionAttemptedAt: "NOW" | null

	if (submission.language) {
		language = submission.language
		languageSource = "submitter"
		languageDetectorVersion = null
		languageDetectionAttemptedAt = null
	} else {
		const detected = await detectLanguage(plainText)
		language = detected.language
		languageSource = "detector"
		languageDetectorVersion = detected.ready ? DETECTOR_VERSION : null
		languageDetectionAttemptedAt = "NOW"
	}

	const result = await env.DB.transaction(async (tx) => {
		const key = await tx
			.prepare(`SELECT ${freshKeyUntil("u")} AS fresh_until FROM users u WHERE u.id = ?`)
			.bind(submitterId)
			.first<{ fresh_until: number | null }>()
		const freshUntil = key?.fresh_until == null ? null : Number(key.fresh_until)
		if (freshUntil !== null) {
			await advisoryXactLockIds(tx, LOCK_NAMESPACE.freshUploads, submitterId)
			const uploads = await tx
				.prepare("SELECT COUNT(*)::INTEGER AS count FROM lyrics WHERE submitter_id = ?")
				.bind(submitterId)
				.first<{ count: number }>()
			if ((uploads?.count ?? 0) >= config.freshKey.dailyUploads) {
				return { refused: true as const, freshUntil }
			}
		}

		const inserted = await tx
			.prepare(
				`
		WITH ids AS (
			SELECT nextval(pg_get_serial_sequence('lyrics', 'id'))::INTEGER AS lyric_id,
				nextval(pg_get_serial_sequence('lyric_revisions', 'id'))::INTEGER AS revision_id
		),
		inserted AS (
			INSERT INTO lyrics (
				video_id, song, artist, album, isrc,
				duration, song_norm, artist_norm, album_norm,
				lyrics, format, language, sync_type, submitter_id,
				lyrics_text_search,
				language_source, language_detector_version, language_detection_attempted_at,
				id, current_revision_id, anchor_revision_id
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, to_tsvector('simple', ?), ?, ?, ${
				languageDetectionAttemptedAt === "NOW" ? "NOW()" : "NULL"
			}, (SELECT lyric_id FROM ids), (SELECT revision_id FROM ids), (SELECT revision_id FROM ids))
			RETURNING id, lyrics, format, sync_type, language, isrc, album, submitter_id, created_at
		),
		base_revision AS (
			INSERT INTO lyric_revisions
				(id, lyrics_id, rev_no, lyrics, format, sync_type, language, isrc, album,
				 album_known, content_hash, author_id, status, created_at)
			SELECT ids.revision_id, inserted.id, 1, inserted.lyrics, inserted.format,
				inserted.sync_type, inserted.language, inserted.isrc, inserted.album, TRUE, ?,
				inserted.submitter_id, 'live', inserted.created_at
			FROM ids, inserted
		)
		SELECT id FROM inserted
		`
			)
			.bind(
				submission.videoId,
				song,
				artist,
				album,
				submission.isrc ? normalizeIsrc(submission.isrc) : null,
				submission.duration,
				songNorm,
				artistNorm,
				albumNorm,
				compressedLyrics,
				submission.format,
				language,
				submission.syncType,
				submitterId,
				plainText,
				languageSource,
				languageDetectorVersion,
				sha256Hex(submission.lyrics)
			)
			.first<{ id: number }>()

		await tx
			.prepare(
				"INSERT INTO lyrics_video_ids (lyrics_id, video_id) VALUES (?, ?) ON CONFLICT DO NOTHING"
			)
			.bind(inserted!.id, submission.videoId)
			.run()
		return { refused: false as const, id: inserted!.id, freshUntil }
	})

	if (result.refused) {
		log.info("new key upload limit reached", {
			videoId: submission.videoId,
			submitter_id: submitterId,
		})
		return { id: -1, created: false, refused: "new_key_limit", heldUntil: result.freshUntil }
	}

	log.info("new lyrics submitted", {
		videoId: submission.videoId,
		id: result.id,
		format: submission.format,
		sync_type: submission.syncType,
	})
	if (result.freshUntil !== null)
		return { id: result.id, created: true, heldUntil: result.freshUntil }

	if (submission.syncType === "linesync" || submission.syncType === "richsync") {
		const submitter = await env.DB.prepare("SELECT key_id FROM users WHERE id = ?")
			.bind(submitterId)
			.first<{ key_id: string }>()

		if (submitter) {
			await recordFulfillment(env, {
				videoId: submission.videoId,
				lyricsId: result.id,
				submitterId,
				submitterKeyId: submitter.key_id,
			})
		}
	}

	await invalidateCache(env, submission.videoId)

	return { id: result.id, created: true }
}

export async function searchBySongArtist(
	env: Env,
	song: string,
	artist: string,
	duration?: number,
	album?: string,
	limit = 20
): Promise<LyricsRow[]> {
	const ids = (
		await songArtistMatches(env, song, artist, duration, album, SONG_SEARCH_MATCHES)
	).slice(0, limit)
	if (ids.length === 0) return []

	const results = await env.DB.prepare(
		`${LYRICS_WITH_SUBMITTER} WHERE l.id = ANY(?) ORDER BY array_position(?::INTEGER[], l.id)`
	)
		.bind(ids, ids)
		.all<LyricsRow>()

	for (const row of results.results) {
		if (isCompressed(row.lyrics)) {
			row.lyrics = await decompress(row.lyrics)
		}
	}

	return results.results
}

export async function isLyricReadable(
	db: D1Compat,
	id: number,
	viewerId: number | null
): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT 1 FROM lyrics l LEFT JOIN users u ON u.id = l.submitter_id
			WHERE l.id = ? AND l.deleted_at IS NULL AND ${readableBy("?::INTEGER")}`
		)
		.bind(id, viewerId, viewerId)
		.first()
	return row !== null
}

export async function getLyricsById(
	env: Env,
	id: number,
	viewerId: number | null = null,
	{ councilReads = true }: { councilReads?: boolean } = {}
): Promise<LyricsRow | null> {
	const result = await env.DB.prepare(
		`${LYRICS_WITH_SUBMITTER} WHERE l.id = ? AND l.deleted_at IS NULL
		AND ${councilReads ? readableBy("?::INTEGER") : ownedOrPublic("?::INTEGER")}`
	)
		.bind(id, ...(councilReads ? [viewerId, viewerId] : [viewerId]))
		.first<LyricsRow>()

	if (result && isCompressed(result.lyrics)) {
		result.lyrics = await decompress(result.lyrics)
	}

	return result
}

async function cacheResult(env: Env, result: LyricsRow, videoId: string): Promise<void> {
	const cacheTtl = Number.parseInt(env.CACHE_TTL_SECONDS) || config.cache.ttlSeconds
	const cacheData = isCompressed(result.lyrics)
		? result
		: { ...result, lyrics: await compress(result.lyrics) }
	await env.CACHE.put(primaryCacheKey(videoId), JSON.stringify(cacheData), {
		expirationTtl: cacheTtl,
	})
}

export async function invalidateCache(env: Env, videoId: string): Promise<void> {
	await invalidateCacheForVideos(env, [videoId])
}

export async function invalidateCacheForVideos(
	env: Env,
	videoIds: string[],
	sink?: Set<string>
): Promise<void> {
	await Promise.all(videoIds.map((videoId) => env.CACHE.delete(primaryCacheKey(videoId))))
	if (sink) for (const videoId of videoIds) sink.add(videoId)
	else notifyLyricsInvalidated(env, videoIds)
}

export async function invalidateCacheForLyric(
	env: Env,
	lyricsId: number,
	sink?: Set<string>
): Promise<void> {
	const rows = await env.DB.prepare(
		`SELECT video_id FROM lyrics_video_ids WHERE lyrics_id = ?
		 UNION
		 SELECT video_id FROM lyrics WHERE id = ?`
	)
		.bind(lyricsId, lyricsId)
		.all<{ video_id: string }>()
	await invalidateCacheForVideos(
		env,
		rows.results.map((r) => r.video_id),
		sink
	)
}

export async function invalidateCacheForSubmitter(
	env: Env,
	keyId: string,
	sink?: Set<string>
): Promise<void> {
	const rows = await env.DB.prepare(
		`SELECT l.video_id
		FROM lyrics l
		JOIN users u ON l.submitter_id = u.id
		WHERE u.key_id = ? AND l.deleted_at IS NULL
		UNION
		SELECT link.video_id
		FROM lyrics_video_ids link
		JOIN lyrics l ON l.id = link.lyrics_id
		JOIN users u ON l.submitter_id = u.id
		WHERE u.key_id = ? AND l.deleted_at IS NULL`
	)
		.bind(keyId, keyId)
		.all<{ video_id: string }>()
	await invalidateCacheForVideos(
		env,
		rows.results.map((r) => r.video_id),
		sink
	)
}

export async function invalidateCacheForSongLabel(env: Env, videoIds: string[]): Promise<void> {
	const linked = await env.DB.prepare(
		`SELECT DISTINCT link.video_id
		FROM lyrics_video_ids link
		JOIN lyrics l ON l.id = link.lyrics_id
		WHERE l.video_id = ANY(?::text[]) AND l.deleted_at IS NULL`
	)
		.bind(videoIds)
		.all<{ video_id: string }>()
	await invalidateCacheForVideos(env, [
		...new Set([...videoIds, ...linked.results.map((r) => r.video_id)]),
	])
	await evictFeedCaches(env)
	await invalidateCuratorLeaderboardCache(env)
}

export async function invalidateCacheForEditor(
	env: Env,
	keyId: string,
	sink?: Set<string>
): Promise<void> {
	const edited = `SELECT r.lyrics_id FROM lyric_revisions r JOIN users u ON u.id = r.author_id
		WHERE u.key_id = ? AND r.status IN ('live', 'past')`
	const rows = await env.DB.prepare(
		`SELECT video_id FROM lyrics WHERE id IN (${edited})
		UNION
		SELECT video_id FROM lyrics_video_ids WHERE lyrics_id IN (${edited})`
	)
		.bind(keyId, keyId)
		.all<{ video_id: string }>()
	await invalidateCacheForVideos(
		env,
		rows.results.map((r) => r.video_id),
		sink
	)
}

export async function invalidateCacheForAccount(
	env: Env,
	keyId: string,
	sink?: Set<string>
): Promise<void> {
	await invalidateCacheForSubmitter(env, keyId, sink)
	await invalidateCacheForEditor(env, keyId, sink)
}

export async function invalidateCacheAfterDelete(env: Env, lyricsId: number): Promise<void> {
	await invalidateCacheForLyric(env, lyricsId)
	await evictFeedCaches(env)
}

export type SoftDeleteResult =
	| { deleted: true }
	| { deleted: false; reason: "not_found" | "forbidden" | "already_deleted" }

export async function softDeleteLyrics(
	env: Env,
	lyricsId: number,
	actingUserId: number,
	role: "submitter" | "admin" | "system",
	reason: string | null = null,
	opts: { deferReputation?: boolean } = {}
): Promise<SoftDeleteResult> {
	const row = await env.DB.prepare(
		`SELECT id, video_id, submitter_id, deleted_at,
			vote_count, effective_score, reputation_penalized, vote_hidden_since, council_hidden_at
		FROM lyrics WHERE id = ?`
	)
		.bind(lyricsId)
		.first<{
			id: number
			video_id: string
			submitter_id: number
			deleted_at: number | null
			vote_count: number
			effective_score: number
			reputation_penalized: boolean
			vote_hidden_since: number | null
			council_hidden_at: number | null
		}>()

	if (!row) return { deleted: false, reason: "not_found" }
	if (row.deleted_at !== null) return { deleted: false, reason: "already_deleted" }
	if (role === "submitter" && row.submitter_id !== actingUserId) {
		return { deleted: false, reason: "forbidden" }
	}

	const penalised = await env.DB.transaction(async (tx) => {
		let penalisedNow = false
		await lockLyricCases(tx, lyricsId)
		const flagged = (await closeOpenCasesForDeletedLyric(tx, lyricsId)).includes("reports")
		const shouldPenalise =
			!row.reputation_penalized &&
			(role === "admin" ||
				(role === "submitter" &&
					(flagged ||
						row.vote_hidden_since != null ||
						row.council_hidden_at != null ||
						(row.vote_count >= 2 && row.effective_score < 0))))

		if (shouldPenalise && row.submitter_id) {
			const flipped = await tx
				.prepare(
					`UPDATE lyrics SET reputation_penalized = TRUE
					WHERE id = ? AND reputation_penalized = FALSE
					RETURNING id`
				)
				.bind(lyricsId)
				.first<{ id: number }>()

			if (flipped) {
				await awardPenaltyXp({ ...env, DB: tx }, row.submitter_id, lyricsId)
				penalisedNow = true
			}
		}

		await tx
			.prepare(
				`UPDATE lyrics SET
					deleted_at = EXTRACT(EPOCH FROM NOW())::INTEGER,
					deleted_by_user_id = ?,
					deleted_by_role = ?,
					deletion_reason = ?
				WHERE id = ? AND deleted_at IS NULL`
			)
			.bind(actingUserId, role, reason, lyricsId)
			.run()
		return penalisedNow
	})

	if (penalised && !opts.deferReputation) {
		await updateReputations(env, [row.submitter_id]).catch((err) =>
			log.error("reputation refresh after delete failed", { lyricsId, error: String(err) })
		)
	}
	await invalidateCacheAfterDelete(env, lyricsId)
	log.info("lyrics deleted", { lyricsId, role, actingUserId, videoId: row.video_id })

	return { deleted: true }
}

const SEARCH_COLUMNS = `
	id, video_id, song, artist, album, isrc, duration,
	format, language, sync_type, score, effective_score,
	vote_count, confidence, created_at, submitter_id,
	committee_approved_at, committee_approved_by
`

export async function searchByQuery(
	env: Env,
	query: string,
	limit: number
): Promise<LyricsSearchResult[]> {
	const normalized = normalize(query)
	if (normalized.length < config.search.minQueryLength) {
		return []
	}

	const { similarityThreshold: threshold, strongMatch } = config.search
	const fuzzy = fuzzyCandidates(normalized)
	const identifier = query.trim()

	// Buckets: 0 identifier, 1 strong metadata, 2 lyrics text, 3 weak metadata. RANKING_EXPR only breaks relevance ties.
	const sql = `
		SELECT DISTINCT ON (id) *, ${aiSong("video_id")} AS ai_generated FROM (
			SELECT ${SEARCH_COLUMNS},
				1.0::DOUBLE PRECISION AS match_score,
				1 AS tier,
				0 AS bucket
			FROM lyrics
			WHERE (${videoServesExpr()} OR isrc = ?) AND deleted_at IS NULL AND NOT ${AUTO_HIDE_PREDICATE}

			UNION ALL

			SELECT *, CASE WHEN match_score >= ${strongMatch} THEN 1 ELSE 3 END AS bucket FROM (
				SELECT ${SEARCH_COLUMNS},
					GREATEST(
						field_score,
						word_similarity(?, song_norm || ' ' || artist_norm)
					)::DOUBLE PRECISION AS match_score,
					2 AS tier
				FROM (
					SELECT ${SEARCH_COLUMNS}, song_norm, artist_norm,
						GREATEST(
							similarity(song_norm, ?),
							similarity(artist_norm, ?),
							COALESCE(similarity(album_norm, ?), 0),
							similarity(song_norm || ' ' || artist_norm, ?)
						) AS field_score
					FROM lyrics
					WHERE deleted_at IS NULL
						AND NOT ${AUTO_HIDE_PREDICATE}
						AND ${fuzzy.sql}
					OFFSET 0 -- keeps the planner from computing field_score twice per row
				) AS candidates
				WHERE field_score > ?
			) AS metadata

			UNION ALL

			SELECT ${SEARCH_COLUMNS},
				ts_rank(lyrics_text_search, plainto_tsquery('simple', ?))::DOUBLE PRECISION AS match_score,
				3 AS tier,
				2 AS bucket
			FROM lyrics
			WHERE lyrics_text_search @@ plainto_tsquery('simple', ?) AND deleted_at IS NULL AND NOT ${AUTO_HIDE_PREDICATE}
		) AS combined
		ORDER BY id, bucket ASC, match_score DESC
	`

	const ranked = `
		SELECT * FROM (${sql}) AS deduped
		ORDER BY bucket ASC, ROUND(match_score::NUMERIC, 1) DESC, (bucket > 0 AND ai_generated), ${RANKING_EXPR} DESC, id ASC
		LIMIT ?
	`

	const result = await env.DB.transaction(async (tx) => {
		await tx
			.prepare("SELECT set_config('pg_trgm.similarity_threshold', ?, true)")
			.bind(String(threshold))
			.run()
		return tx
			.prepare(ranked)
			.bind(
				identifier,
				identifier,
				normalizeIsrc(identifier),
				normalized,
				normalized,
				normalized,
				normalized,
				normalized,
				...fuzzy.params,
				threshold,
				identifier,
				identifier,
				limit
			)
			.all<LyricsSearchResult>()
	})

	await attachSubmitters(env, result.results)
	return result.results
}

async function attachSubmitters(env: Env, rows: LyricsSearchResult[]): Promise<void> {
	const ids = [...new Set(rows.map((r) => r.submitter_id).filter((id): id is number => id != null))]
	if (ids.length === 0) return
	const placeholders = ids.map(() => "?").join(", ")
	const { results } = await env.DB.prepare(
		`SELECT id, key_id, reputation, nickname FROM users WHERE id IN (${placeholders})`
	)
		.bind(...ids)
		.all<{ id: number; key_id: string; reputation: number; nickname: string | null }>()
	const byId = new Map(results.map((u) => [u.id, u]))
	for (const row of rows) {
		const user = row.submitter_id != null ? byId.get(row.submitter_id) : undefined
		if (user) {
			row.submitter_key_id = user.key_id
			row.submitter_reputation = user.reputation
			row.submitter_nickname = user.nickname
		}
	}
}
