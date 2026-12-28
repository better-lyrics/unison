import { config } from "@/config"
import { aiSong, uncreditedSince } from "@/db/ai-songs"
import { AVATAR_COLUMNS, AVATAR_JOINS, type AvatarRow, avatarUrlForRow } from "@/db/avatar-join"
import { getBadgeSummaries } from "@/db/badge-summary"
import { cappedCredit, joinedAfterCredit, unconfirmedCredit } from "@/db/board-credit"
import { getXpForUsers } from "@/db/contribution-events"
import {
	AUTO_HIDE_PREDICATE,
	AUTO_HIDE_PREDICATE_JOINED,
	RANKING_EXPR,
	deboost,
	noServableSyncedVariantServes,
} from "@/db/predicates"
import { windowCutoff } from "@/db/requests"
import type { BadgeRef, Env } from "@/types"
import { isLinkBlacklisted } from "@/utils/blacklist"
import { type TierName, tierForRank } from "@/utils/tiers"
import { levelForXp } from "@/utils/xp"

export const CURATOR_LEADERBOARD_CACHE_KEY = "leaderboard:users"

const curatorBoardCacheKey = (limit: number) => `${CURATOR_LEADERBOARD_CACHE_KEY}:board:${limit}`

const CREDITED_SCORE_EXPR = `CASE
	WHEN loyal_only OR ${uncreditedSince("video_id", "created_at")} THEN LEAST(effective_score, 0)
	ELSE effective_score
END`

const TIERED_CURATORS_CACHE_KEY = `${CURATOR_LEADERBOARD_CACHE_KEY}:tiered`

export async function invalidateCuratorLeaderboardCache(env: Env): Promise<void> {
	const { rankScanLimit, topN } = config.requests.leaderboard
	await Promise.all([
		env.CACHE.delete(CURATOR_LEADERBOARD_CACHE_KEY),
		env.CACHE.delete(curatorBoardCacheKey(rankScanLimit)),
		env.CACHE.delete(curatorBoardCacheKey(topN)),
		env.CACHE.delete(TIERED_CURATORS_CACHE_KEY),
	])
}

async function readCachedBoard(env: Env, key: string): Promise<CuratorLeaderboardRow[] | null> {
	const cached = await env.CACHE.get(key)
	if (!cached) return null
	try {
		return JSON.parse(cached) as CuratorLeaderboardRow[]
	} catch {
		await env.CACHE.delete(key)
		return null
	}
}

async function cacheBoard(env: Env, key: string, board: CuratorLeaderboardRow[]): Promise<void> {
	await env.CACHE.put(key, JSON.stringify(board), {
		expirationTtl: config.requests.leaderboard.cacheTtl,
	})
}

export interface SongLeaderboardRow {
	videoId: string
	song: string
	artist: string
	thumbnailUrl: string | null
	demand: number
	/** Request count for `most_wanted` rows; in-window `bad_sync` report count for `needs_fixing` rows. */
	requestCount: number
	section: "most_wanted" | "needs_fixing"
	rank: number
}

interface MostWantedRow {
	video_id: string
	song: string
	artist: string
	thumbnail_url: string | null
	demand: number
	request_count: number
}

interface NeedsFixingRow {
	video_id: string
	song: string
	artist: string
	thumbnail_url: string | null
	demand: number
	report_count: number
}

async function queryMostWanted(env: Env, limit: number): Promise<MostWantedRow[]> {
	const res = await env.DB.prepare(
		`SELECT rs.video_id, rs.song, rs.artist, rs.thumbnail_url,
		        SUM(lr.weight) AS demand,
		        COUNT(*) AS request_count
		 FROM lyrics_requests lr
		 JOIN requested_songs rs ON rs.video_id = lr.video_id
		 WHERE lr.created_at > ?
		   AND ${noServableSyncedVariantServes("lr.video_id")}
		   AND NOT ${aiSong("lr.video_id")}
		 GROUP BY rs.video_id, rs.song, rs.artist, rs.thumbnail_url
		 ORDER BY demand DESC, rs.video_id ASC
		 LIMIT ?`
	)
		.bind(windowCutoff(), limit)
		.all<MostWantedRow>()
	return res.results
}

export interface MostWantedCursor {
	demand: number
	videoId: string
	cutoff: number
	lastRank: number
}

export async function getMostWantedPage(
	env: Env,
	cursor: MostWantedCursor | null,
	limit: number
): Promise<{ items: SongLeaderboardRow[]; nextCursor: MostWantedCursor | null }> {
	const havingClause = cursor
		? `HAVING SUM(lr.weight) < ?
		    OR (SUM(lr.weight) = ? AND rs.video_id > ?)`
		: ""

	const sql = `SELECT rs.video_id, rs.song, rs.artist, rs.thumbnail_url,
	        SUM(lr.weight) AS demand,
	        COUNT(*) AS request_count
	 FROM lyrics_requests lr
	 JOIN requested_songs rs ON rs.video_id = lr.video_id
	 WHERE lr.created_at > ?
	   AND ${noServableSyncedVariantServes("lr.video_id")}
	   AND NOT ${aiSong("lr.video_id")}
	 GROUP BY rs.video_id, rs.song, rs.artist, rs.thumbnail_url
	 ${havingClause}
	 ORDER BY demand DESC, rs.video_id ASC
	 LIMIT ?`

	const cutoff = cursor ? cursor.cutoff : windowCutoff()
	const baseRank = cursor ? cursor.lastRank : 0
	const params: unknown[] = [cutoff]
	if (cursor) {
		params.push(cursor.demand, cursor.demand, cursor.videoId)
	}
	params.push(limit)

	const res = await env.DB.prepare(sql)
		.bind(...params)
		.all<MostWantedRow>()

	const items: SongLeaderboardRow[] = res.results.map((r, i) => ({
		videoId: r.video_id,
		song: r.song,
		artist: r.artist,
		thumbnailUrl: r.thumbnail_url,
		demand: Number(r.demand),
		requestCount: Number(r.request_count),
		section: "most_wanted",
		rank: baseRank + i + 1,
	}))

	const last = items[items.length - 1]
	const nextCursor =
		items.length < limit
			? null
			: { demand: last.demand, videoId: last.videoId, cutoff, lastRank: last.rank }

	return { items, nextCursor }
}

async function queryNeedsFixing(env: Env, limit: number): Promise<NeedsFixingRow[]> {
	const res = await env.DB.prepare(
		`WITH top_synced AS (
		   SELECT DISTINCT ON (video_id) id, video_id, song, artist
		   FROM lyrics
		   WHERE sync_type IN ('linesync', 'richsync')
		     AND deleted_at IS NULL
		     AND NOT ${AUTO_HIDE_PREDICATE}
		     AND NOT ${aiSong("video_id")}
		   ORDER BY video_id, ${RANKING_EXPR} DESC
		 )
		 SELECT ts.video_id, ts.song, ts.artist, rs.thumbnail_url,
		        SUM(COALESCE(u.reputation, 1.0)) AS demand,
		        COUNT(r.id) AS report_count
		 FROM top_synced ts
		 JOIN reports r
		   ON r.lyrics_id = ts.id AND r.reason = 'bad_sync' AND r.created_at > ?
		 LEFT JOIN users u ON u.id = r.user_id
		 LEFT JOIN requested_songs rs ON rs.video_id = ts.video_id
		 GROUP BY ts.video_id, ts.song, ts.artist, rs.thumbnail_url
		 HAVING COUNT(r.id) >= ?
		 ORDER BY demand DESC, ts.video_id ASC
		 LIMIT ?`
	)
		.bind(windowCutoff(), config.requests.needsFixingReportThreshold, limit)
		.all<NeedsFixingRow>()
	return res.results
}

export async function getSongLeaderboard(
	env: Env,
	limit: number
): Promise<{ mostWanted: SongLeaderboardRow[]; needsFixing: SongLeaderboardRow[] }> {
	const [wanted, fixing] = await Promise.all([
		queryMostWanted(env, limit),
		queryNeedsFixing(env, limit),
	])

	const mostWanted: SongLeaderboardRow[] = wanted.map((r, i) => ({
		videoId: r.video_id,
		song: r.song,
		artist: r.artist,
		thumbnailUrl: r.thumbnail_url,
		demand: Number(r.demand),
		requestCount: Number(r.request_count),
		section: "most_wanted",
		rank: i + 1,
	}))

	const needsFixing: SongLeaderboardRow[] = fixing.map((r, i) => ({
		videoId: r.video_id,
		song: r.song,
		artist: r.artist,
		thumbnailUrl: r.thumbnail_url,
		demand: Number(r.demand),
		requestCount: Number(r.report_count),
		section: "needs_fixing",
		rank: i + 1,
	}))

	return { mostWanted, needsFixing }
}

export async function getSongRank(
	env: Env,
	videoId: string
): Promise<{ section: "most_wanted" | "needs_fixing"; rank: number; demand: number } | null> {
	const { mostWanted, needsFixing } = await getSongLeaderboard(
		env,
		config.requests.leaderboard.rankScanLimit
	)
	const hit =
		mostWanted.find((r) => r.videoId === videoId) ?? needsFixing.find((r) => r.videoId === videoId)
	return hit ? { section: hit.section, rank: hit.rank, demand: hit.demand } : null
}

export interface CuratorLeaderboardRow {
	keyId: string
	reputation: number
	score: number
	submissionCount: number
	totalUpvotes: number
	fulfilledCount: number
	fulfilledDemand: number
	rank: number
	community: boolean
	nickname: string | null
	discordLinked: boolean
	tier: TierName | null
	level: number
	xp: number
	xpForNext: number | null
	xpFloor: number
	badgeCount: number
	topBadge: BadgeRef | null
	featured: BadgeRef[]
	avatarUrl: string | null
}

interface CuratorRow extends AvatarRow {
	user_id: number
	key_id: string
	reputation: number
	score: number
	submission_count: number
	total_upvotes: number
	fulfilled_count: number
	fulfilled_demand: number
	nickname: string | null
	discord_linked: boolean
	total_count: number
}

export async function getCuratorLeaderboard(
	env: Env,
	limit: number
): Promise<CuratorLeaderboardRow[]> {
	const cacheKey = curatorBoardCacheKey(limit)
	const cached = await readCachedBoard(env, cacheKey)
	if (cached) return cached
	const board = await queryCuratorBoard(env, limit)
	await cacheBoard(env, cacheKey, board)
	return board
}

async function queryCuratorBoard(env: Env, limit: number): Promise<CuratorLeaderboardRow[]> {
	const res = await env.DB.prepare(
		`SELECT u.id AS user_id, u.key_id, u.reputation, u.nickname, ${AVATAR_COLUMNS},
		        agg.score, agg.submission_count, agg.total_upvotes,
		        COALESCE(ff.fulfilled_count, 0) AS fulfilled_count,
		        COALESCE(ff.fulfilled_demand, 0) AS fulfilled_demand,
		        (dl.key_id IS NOT NULL) AS discord_linked,
		        COUNT(*) OVER () AS total_count
		 FROM (
		   SELECT submitter_id, submission_count, total_upvotes,
		          credit - unconfirmed AS confirmed_score,
		          ${cappedCredit("credit - unconfirmed", "unconfirmed")} AS score
		   FROM (
		     SELECT submitter_id,
		            SUM(c.credit) AS credit,
		            SUM(${unconfirmedCredit("lyrics", "c.credit")}) AS unconfirmed,
		            COUNT(*) AS submission_count,
		            SUM(upvotes) AS total_upvotes
		     FROM lyrics
		     CROSS JOIN LATERAL (SELECT ${deboost(CREDITED_SCORE_EXPR, "")} AS credit) c
		     WHERE deleted_at IS NULL
		       AND submitter_id IS NOT NULL
		       AND NOT ${AUTO_HIDE_PREDICATE}
		     GROUP BY submitter_id
		   ) credited
		 ) agg
		 JOIN users u ON u.id = agg.submitter_id
		 LEFT JOIN (
		   SELECT f.submitter_id,
		          COUNT(*) AS fulfilled_count,
		          SUM(f.demand_snapshot) AS fulfilled_demand
		   FROM request_fulfillments f
		   JOIN lyrics l ON l.id = f.lyrics_id
		   WHERE l.deleted_at IS NULL AND NOT ${AUTO_HIDE_PREDICATE_JOINED}
		     AND NOT ${uncreditedSince("l.video_id", "f.fulfilled_at")}
		   GROUP BY f.submitter_id
		 ) ff ON ff.submitter_id = u.id
		 ${AVATAR_JOINS}
		 ORDER BY agg.score DESC, agg.confirmed_score DESC, ${joinedAfterCredit("u")} ASC, u.key_id ASC
		 LIMIT ?`
	)
		.bind(limit)
		.all<CuratorRow>()

	const rows = res.results
	const total = Number(rows[0]?.total_count ?? 0)
	const userIds = rows.map((r) => r.user_id)
	const [xpMap, badgeSummaries] = await Promise.all([
		getXpForUsers(env, userIds),
		getBadgeSummaries(env, userIds),
	])

	// The community account is shown by score but sits outside the competition: it holds no
	// rank or tier and is excluded from the denominator, so real curators own ranks 1..N.
	const rankedTotal = total - rows.filter((r) => isLinkBlacklisted(r.key_id)).length
	let rankedSoFar = 0
	const board = rows.map((r) => {
		const xp = xpMap.get(r.user_id) ?? 0
		const { level, xpForNext, xpFloor } = levelForXp(xp, config.gamification.xp.levelThresholds)
		const summary = badgeSummaries.get(r.user_id)
		const community = isLinkBlacklisted(r.key_id)
		const rank = community ? 0 : ++rankedSoFar
		return {
			keyId: r.key_id,
			reputation: Number(r.reputation),
			score: Number(r.score),
			submissionCount: Number(r.submission_count),
			totalUpvotes: Number(r.total_upvotes),
			fulfilledCount: Number(r.fulfilled_count ?? 0),
			fulfilledDemand: Number(r.fulfilled_demand ?? 0),
			rank,
			community,
			nickname: r.nickname ?? null,
			discordLinked: Boolean(r.discord_linked),
			tier: community ? null : tierForRank(rank, rankedTotal, config.gamification.tiers),
			level,
			xp,
			xpForNext,
			xpFloor,
			badgeCount: summary?.badgeCount ?? 0,
			topBadge: summary?.topBadge ?? null,
			featured: summary?.featured ?? [],
			avatarUrl: avatarUrlForRow(r),
		}
	})

	return board
}

export async function getCuratorRank(
	env: Env,
	keyId: string
): Promise<CuratorLeaderboardRow | null> {
	const all = await getCuratorLeaderboard(env, config.requests.leaderboard.rankScanLimit)
	return all.find((r) => r.keyId === keyId) ?? null
}

export async function getTieredCurators(env: Env): Promise<CuratorLeaderboardRow[]> {
	const cached = await readCachedBoard(env, TIERED_CURATORS_CACHE_KEY)
	if (cached) return cached
	let limit = config.requests.leaderboard.rankScanLimit
	let board = await getCuratorLeaderboard(env, limit)
	while (board.length === limit && board.at(-1)?.tier != null) {
		limit *= 2
		board = await queryCuratorBoard(env, limit)
	}
	const tiered = board.filter((r) => r.tier !== null)
	await cacheBoard(env, TIERED_CURATORS_CACHE_KEY, tiered)
	return tiered
}

type TierMap = Map<string, TierName | null>

const recentTierMaps = new WeakMap<Env["CACHE"], { expiresAt: number; map: Promise<TierMap> }>()

/** Every lyric response reads this map, so each process parses it once per `tierMapMemoMs`. */
export function getCuratorTierMap(env: Env): Promise<TierMap> {
	const recent = recentTierMaps.get(env.CACHE)
	if (recent && recent.expiresAt > Date.now()) return recent.map
	const map = loadCuratorTierMap(env)
	recentTierMaps.set(env.CACHE, {
		expiresAt: Date.now() + config.requests.leaderboard.tierMapMemoMs,
		map,
	})
	map.catch(() => recentTierMaps.delete(env.CACHE))
	return map
}

async function loadCuratorTierMap(env: Env): Promise<TierMap> {
	const cached = await env.CACHE.get("curator:tier-map")
	if (cached) {
		try {
			return new Map(JSON.parse(cached) as [string, TierName | null][])
		} catch {
			await env.CACHE.delete("curator:tier-map")
		}
	}
	const board = await getCuratorLeaderboard(env, config.requests.leaderboard.rankScanLimit)
	const entries = board.map((r) => [r.keyId, r.tier] as [string, TierName | null])
	await env.CACHE.put("curator:tier-map", JSON.stringify(entries), {
		expirationTtl: config.requests.leaderboard.cacheTtl,
	})
	return new Map(entries)
}
