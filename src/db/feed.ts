import { config } from "@/config"
import { aiSong } from "@/db/ai-songs"
import {
	FEED_SORTS,
	type FeedFilters,
	buildFilterFragments,
	buildOrderByClause,
	hasAnyFilter,
} from "@/db/feed-filters"
import {
	BANNED_SUBMITTER_PREDICATE,
	FRESH_SUBMITTER_PREDICATE,
	RANKING_EXPR,
	OWNER_HIDE_PREDICATE,
	REPORT_HIDE_PREDICATE,
	heldUntilOf,
} from "@/db/predicates"
import { Logger } from "@/infra/logger"
import type { Env, FeedItem } from "@/types"

const log = new Logger("feed")

const FEED_COLUMNS = `
	id, video_id, song, artist, album, isrc, duration,
	format, language, sync_type, score, effective_score,
	vote_count, confidence, created_at, submitter_id,
	committee_approved_at, committee_approved_by
`

const GLOBAL_FEED_PREFIX = "feed:global:"
const SEALED_FEED_PREFIX = "feed:sealed:"

const FEED_CACHE_KEYS = Array.from({ length: config.feed.maxLimit }, (_, i) => i + 1).flatMap(
	(limit) =>
		FEED_SORTS.flatMap((sort) =>
			[false, true].flatMap((sealed) => globalFeedCacheKey(limit, { sort, sealed }) ?? [])
		)
)

export async function evictFeedCaches(env: Env): Promise<void> {
	await env.CACHE.delete(...FEED_CACHE_KEYS)
}

function globalFeedCacheKey(limit: number, filters: FeedFilters): string | null {
	if (!Number.isInteger(limit) || limit < 1 || limit > config.feed.maxLimit) return null
	if (!hasAnyFilter(filters)) return `${GLOBAL_FEED_PREFIX}${limit}`
	const { sealed, sort, sortDir, ...rest } = filters
	if (sortDir === "asc" || Object.values(rest).some((value) => value !== undefined)) return null
	if (sealed) return `${SEALED_FEED_PREFIX}${sort ?? "default"}:${limit}`
	return `${GLOBAL_FEED_PREFIX}${sort}:${limit}`
}

export async function getGlobalFeed(
	env: Env,
	limit: number,
	offset?: number,
	excludeIds?: number[],
	filters: FeedFilters = {}
): Promise<FeedItem[]> {
	const hasOffset = offset !== undefined && offset > 0
	const hasExclusions = excludeIds && excludeIds.length > 0
	const cacheKey = !hasOffset && !hasExclusions ? globalFeedCacheKey(limit, filters) : null

	if (cacheKey) {
		const cached = await env.CACHE.get(cacheKey)
		if (cached) {
			try {
				return JSON.parse(cached) as FeedItem[]
			} catch {
				await env.CACHE.delete(cacheKey)
			}
		}
	}

	const conditions = [
		"effective_score > 0",
		"deleted_at IS NULL",
		`NOT ${BANNED_SUBMITTER_PREDICATE}`,
		`NOT ${FRESH_SUBMITTER_PREDICATE}`,
		`NOT ${REPORT_HIDE_PREDICATE}`,
		`NOT ${aiSong("video_id")}`,
	]
	const params: (number | string)[] = []

	const fragments = buildFilterFragments(filters)
	conditions.push(...fragments.conditions)
	params.push(...fragments.params)

	if (hasExclusions) {
		const placeholders = excludeIds.map(() => "?").join(", ")
		conditions.push(`id NOT IN (${placeholders})`)
		params.push(...excludeIds)
	}

	params.push(limit)
	if (hasOffset) params.push(offset)

	const orderBy = buildOrderByClause(filters, `${RANKING_EXPR} DESC`)

	const sql = `
		SELECT * FROM (
			SELECT DISTINCT ON (video_id) ${FEED_COLUMNS}
			FROM lyrics
			WHERE ${conditions.join(" AND ")}
			ORDER BY video_id, ${RANKING_EXPR} DESC
		) AS unique_videos
		ORDER BY ${orderBy}
		LIMIT ?${hasOffset ? " OFFSET ?" : ""}
	`

	const result = await env.DB.prepare(sql)
		.bind(...params)
		.all<FeedItem>()

	if (cacheKey) {
		env.CACHE.put(cacheKey, JSON.stringify(result.results), {
			expirationTtl: config.feed.globalCacheTtl,
		}).catch((err) => log.error("failed to cache global feed", { error: String(err) }))
	}

	return result.results
}

export { FEED_COLUMNS }

export async function getMySubmissions(
	env: Env,
	userId: number,
	limit: number,
	offset?: number,
	filters: FeedFilters = {}
): Promise<FeedItem[]> {
	const hasOffset = offset !== undefined && offset > 0
	const conditions = ["submitter_id = ?", "deleted_at IS NULL"]
	const params: (number | string)[] = [userId]

	const fragments = buildFilterFragments(filters)
	conditions.push(...fragments.conditions)
	params.push(...fragments.params)

	params.push(limit)
	if (hasOffset) params.push(offset)

	const orderBy = buildOrderByClause(filters, "created_at DESC, id DESC")

	const sql = `
		SELECT ${FEED_COLUMNS}, ${OWNER_HIDE_PREDICATE} AS hidden, ${heldUntilOf("lyrics.")} AS held_until,
			${aiSong("video_id")} AS ai_generated
		FROM lyrics
		WHERE ${conditions.join(" AND ")}
		ORDER BY ${orderBy}
		LIMIT ?${hasOffset ? " OFFSET ?" : ""}
	`

	const result = await env.DB.prepare(sql)
		.bind(...params)
		.all<FeedItem>()

	return result.results
}

export async function getPersonalizedFeed(
	env: Env,
	userId: number,
	limit: number,
	offset?: number,
	filters: FeedFilters = {}
): Promise<FeedItem[]> {
	const artistsResult = await env.DB.prepare(
		`
		SELECT DISTINCT artist_norm FROM (
			SELECT l.artist_norm
			FROM votes v
			JOIN lyrics l ON l.id = v.lyrics_id
			WHERE v.user_id = ? AND v.vote = 1

			UNION

			SELECT artist_norm
			FROM lyrics
			WHERE submitter_id = ?
		) AS preferred
		LIMIT ?
		`
	)
		.bind(userId, userId, config.feed.maxArtists)
		.all<{ artist_norm: string }>()

	const artists = artistsResult.results.map((r) => r.artist_norm)

	if (artists.length === 0) {
		log.debug("no history for user, falling back to global", { userId })
		return getGlobalFeed(env, limit, offset, undefined, filters)
	}

	const artistPlaceholders = artists.map(() => "?").join(", ")
	const hasOffset = offset !== undefined && offset > 0
	const fragments = buildFilterFragments(filters)
	const innerWhere = [
		"effective_score > 0",
		"deleted_at IS NULL",
		`NOT ${BANNED_SUBMITTER_PREDICATE}`,
		`NOT ${FRESH_SUBMITTER_PREDICATE}`,
		`NOT ${REPORT_HIDE_PREDICATE}`,
		`NOT ${aiSong("video_id")}`,
		...fragments.conditions,
	]

	const params: (number | string)[] = [...artists, userId, ...fragments.params, limit]
	if (hasOffset) params.push(offset)

	const outerOrderBy = buildOrderByClause(filters, `${RANKING_EXPR} DESC`)

	// The preferred-artist boost is a feature of the default discovery feed only.
	// When the user picks an explicit sort, that label is the contract: honor it
	// globally instead of pinning preferred items above the true top result.
	const isDefaultSort = !filters.sort || filters.sort === "default"
	const personalizedBoost = isDefaultSort ? "is_personalized DESC, " : ""

	// Single-stream query so OFFSET applies to one stable order; preferred-artist
	// items boost to the top via is_personalized DESC without a second SELECT,
	// which would otherwise let the same item reappear across page boundaries.
	const sql = `
		SELECT * FROM (
			SELECT DISTINCT ON (video_id) ${FEED_COLUMNS}, artist_norm,
				CASE
					WHEN artist_norm IN (${artistPlaceholders})
						AND id NOT IN (SELECT lyrics_id FROM votes WHERE user_id = ?)
					THEN 1 ELSE 0
				END AS is_personalized
			FROM lyrics
			WHERE ${innerWhere.join(" AND ")}
			ORDER BY video_id, ${RANKING_EXPR} DESC
		) AS unique_videos
		ORDER BY ${personalizedBoost}${outerOrderBy}
		LIMIT ?${hasOffset ? " OFFSET ?" : ""}
	`

	const result = await env.DB.prepare(sql)
		.bind(...params)
		.all<FeedItem>()
	return result.results
}
