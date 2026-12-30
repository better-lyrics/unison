import { config } from "@/config"
import { uncreditedSince } from "@/db/ai-songs"
import { defaultFeaturedKeys, parseStoredFeatured } from "@/db/badge-summary"
import { BADGES } from "@/db/badges/definitions"
import { type BadgeEvaluation, DERIVATIONS, evaluateForUsers } from "@/db/badges/derivation"
import { getXp } from "@/db/contribution-events"
import { getCuratorRank } from "@/db/leaderboard"
import {
	SUPPORTER_KEY,
	SUPPORTER_STANDING_COLUMNS,
	SUPPORTER_STANDING_JOIN,
	type SupporterStandingRow,
	standingFromRow,
} from "@/db/supporter-standing"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"
import { isLinkBlacklisted } from "@/utils/blacklist"
import type { TierName } from "@/utils/tiers"
import { levelForXp } from "@/utils/xp"

const log = new Logger("badges")

export interface AwardedBadge {
	key: string
	tier?: number
}

export interface UserBadgeAward {
	userId: number
	badges: AwardedBadge[]
}

export interface UserBadge {
	key: string
	earned: boolean
	earnedAt?: number
	endedAt?: number
	tier?: number
	progress?: { current: number; next: number | null }
	featured: boolean
}

export interface ExpertiseEntry {
	scope: "artist" | "language"
	name: string
	rank: number
}

export interface UserGamification {
	keyId: string
	level: number
	xp: number
	xpForNext: number | null
	xpFloor: number
	tier: TierName | null
	tierRank: number | null
	badges: UserBadge[]
	featured: string[]
	counts: { earned: number; total: number }
	topExpertise?: ExpertiseEntry[]
}

export type SetFeaturedResult =
	| { ok: true; gamification: UserGamification }
	| { ok: false; reason: "unearned" | "over_cap" }

const UPSERT_AWARD = `INSERT INTO badge_awards (user_id, badge_key, tier)
	VALUES (?, ?, ?)
	ON CONFLICT (user_id, badge_key)
	DO UPDATE SET tier = EXCLUDED.tier
	WHERE COALESCE(EXCLUDED.tier, 0) > COALESCE(badge_awards.tier, 0)
	RETURNING id`

const NON_COMMUNITY_KEYS = BADGES.map((b) => b.key).filter(
	(k) => k !== "community" && DERIVATIONS[k] !== undefined
)

// Secret badges are not attainable by the general public, so they only appear in a
// user's list (and count) once earned, never as a locked "havable" badge.
const SECRET_KEYS = new Set(BADGES.filter((b) => b.secret).map((b) => b.key))

function applicableKeys(keyId: string): string[] {
	return isLinkBlacklisted(keyId) ? ["community"] : NON_COMMUNITY_KEYS
}

function higherTier(a: number | null | undefined, b: number | undefined): number | undefined {
	const tiers = [a, b].filter((t): t is number => typeof t === "number")
	return tiers.length > 0 ? Math.max(...tiers) : undefined
}

/** Stores every new badge and higher tier these users have earned, reading each rule once for all of them. */
export async function evaluateAndAward(env: Env, userIds: number[]): Promise<UserBadgeAward[]> {
	if (userIds.length === 0) return []
	const { results: users } = await env.DB.prepare(
		"SELECT id, key_id FROM users WHERE id = ANY(?::int[]) ORDER BY id"
	)
		.bind(userIds)
		.all<{ id: number; key_id: string }>()
	const community = users.filter((u) => isLinkBlacklisted(u.key_id)).map((u) => u.id)
	const everyoneElse = users.filter((u) => !isLinkBlacklisted(u.key_id)).map((u) => u.id)

	const { results: stored } = await env.DB.prepare(
		"SELECT user_id, badge_key, tier FROM badge_awards WHERE user_id = ANY(?::int[])"
	)
		.bind(userIds)
		.all<{ user_id: number; badge_key: string; tier: number | null }>()
	const storedTiers = new Map(stored.map((r) => [`${r.user_id}:${r.badge_key}`, r.tier ?? 0]))

	const awarded = new Map<number, AwardedBadge[]>()
	const award = async (userId: number, key: string, tier?: number) => {
		const storedTier = storedTiers.get(`${userId}:${key}`)
		if (storedTier !== undefined && storedTier >= (tier ?? 0)) return
		const row = await env.DB.prepare(UPSERT_AWARD)
			.bind(userId, key, tier ?? null)
			.first<{ id: number }>()
			.catch((err) => {
				log.error("badge award failed", { userId, key, error: (err as Error).message })
				return null
			})
		if (row) awarded.set(userId, [...(awarded.get(userId) ?? []), { key, tier }])
	}

	for (const userId of community) await award(userId, "community")
	for (const key of NON_COMMUNITY_KEYS) {
		if (key === SUPPORTER_KEY) continue
		const earned = await evaluateForUsers(env, key, everyoneElse).catch((err) => {
			log.error("badge eval failed", { key, error: (err as Error).message })
			return new Map<number, BadgeEvaluation>()
		})
		for (const [userId, { tier }] of earned) await award(userId, key, tier)
	}
	return [...awarded].map(([userId, badges]) => ({ userId, badges }))
}

const EXPERT_LYRIC = `deleted_at IS NULL AND confidence IN ('medium','high')
	AND NOT ${uncreditedSince("video_id", "created_at")}`

async function computeTopExpertise(env: Env, userId: number): Promise<ExpertiseEntry[]> {
	const entries: ExpertiseEntry[] = []

	const topArtist = await env.DB.prepare(
		`SELECT artist, COUNT(*) AS n FROM lyrics
		 WHERE submitter_id = ? AND ${EXPERT_LYRIC}
		 GROUP BY artist ORDER BY n DESC, artist ASC LIMIT 1`
	)
		.bind(userId)
		.first<{ artist: string; n: string | number }>()
	if (topArtist) {
		const count = Number(topArtist.n)
		const rankRow = await env.DB.prepare(
			`SELECT COUNT(*) + 1 AS rank FROM (
			   SELECT submitter_id, COUNT(*) AS n FROM lyrics
			   WHERE artist = ? AND ${EXPERT_LYRIC}
			     AND submitter_id IS NOT NULL
			   GROUP BY submitter_id
			 ) t WHERE t.n > ?`
		)
			.bind(topArtist.artist, count)
			.first<{ rank: string | number }>()
		entries.push({ scope: "artist", name: topArtist.artist, rank: Number(rankRow?.rank ?? 1) })
	}

	const topLanguage = await env.DB.prepare(
		`SELECT language, COUNT(*) AS n FROM lyrics
		 WHERE submitter_id = ? AND ${EXPERT_LYRIC}
		   AND language IS NOT NULL
		 GROUP BY language ORDER BY n DESC, language ASC LIMIT 1`
	)
		.bind(userId)
		.first<{ language: string; n: string | number }>()
	if (topLanguage) {
		const count = Number(topLanguage.n)
		const rankRow = await env.DB.prepare(
			`SELECT COUNT(*) + 1 AS rank FROM (
			   SELECT submitter_id, COUNT(*) AS n FROM lyrics
			   WHERE language = ? AND ${EXPERT_LYRIC}
			     AND submitter_id IS NOT NULL
			   GROUP BY submitter_id
			 ) t WHERE t.n > ?`
		)
			.bind(topLanguage.language, count)
			.first<{ rank: string | number }>()
		entries.push({
			scope: "language",
			name: topLanguage.language,
			rank: Number(rankRow?.rank ?? 1),
		})
	}

	return entries
}

export async function getUserBadges(env: Env, keyId: string): Promise<UserGamification> {
	const thresholds = config.gamification.xp.levelThresholds

	const user = await env.DB.prepare(
		`SELECT u.id, u.featured_badges, ${SUPPORTER_STANDING_COLUMNS}
		FROM users u ${SUPPORTER_STANDING_JOIN} WHERE u.key_id = ?`
	)
		.bind(keyId)
		.first<{ id: number; featured_badges: string | null } & SupporterStandingRow>()

	if (!user) {
		const { level, xpForNext, xpFloor } = levelForXp(0, thresholds)
		return {
			keyId,
			level,
			xp: 0,
			xpForNext,
			xpFloor,
			tier: null,
			tierRank: null,
			badges: [],
			featured: [],
			counts: { earned: 0, total: applicableKeys(keyId).filter((k) => !SECRET_KEYS.has(k)).length },
		}
	}

	const userId = user.id
	const xp = await getXp(env, userId)
	const { level, xpForNext, xpFloor } = levelForXp(xp, thresholds)

	const rank = await getCuratorRank(env, keyId)
	const standing = standingFromRow(user)
	const storedFeatured = parseStoredFeatured(user.featured_badges).filter(
		(k) => k !== SUPPORTER_KEY || standing?.active
	)

	const earnedRows = await env.DB.prepare(
		"SELECT badge_key, tier, awarded_at FROM badge_awards WHERE user_id = ?"
	)
		.bind(userId)
		.all<{ badge_key: string; tier: number | null; awarded_at: string | number }>()
	const earnedMap = new Map<string, { tier: number | null; awardedAt: number }>()
	for (const r of earnedRows.results) {
		earnedMap.set(r.badge_key, { tier: r.tier, awardedAt: Number(r.awarded_at) })
	}

	const community = isLinkBlacklisted(keyId)

	const badges: UserBadge[] = []
	for (const key of applicableKeys(keyId)) {
		if (key === SUPPORTER_KEY) {
			badges.push({
				key,
				earned: standing?.active ?? false,
				earnedAt: standing?.since ?? undefined,
				endedAt:
					standing && !standing.active && standing.until != null
						? Math.min(standing.until, Math.floor(Date.now() / 1000))
						: undefined,
				featured: false,
			})
			continue
		}
		const evaluation = await DERIVATIONS[key](env, userId)
		const award = earnedMap.get(key)
		const earned = award !== undefined || evaluation.earned
		if (SECRET_KEYS.has(key) && !earned) continue
		badges.push({
			key,
			earned,
			earnedAt: award?.awardedAt,
			tier: earned ? higherTier(award?.tier, evaluation.tier) : undefined,
			progress: evaluation.progress,
			featured: false,
		})
	}

	const earnedAwards = badges
		.filter((b) => b.earned)
		.map((b) => ({ key: b.key, tier: b.tier ?? null }))
	const featured = storedFeatured.length > 0 ? storedFeatured : defaultFeaturedKeys(earnedAwards)
	const featuredSet = new Set(featured)
	for (const b of badges) b.featured = b.earned && featuredSet.has(b.key)

	const result: UserGamification = {
		keyId,
		level,
		xp,
		xpForNext,
		xpFloor,
		tier: rank?.tier ?? null,
		tierRank: community ? null : (rank?.rank ?? null),
		badges,
		featured,
		counts: { earned: badges.filter((b) => b.earned).length, total: badges.length },
	}

	if (!community) {
		const topExpertise = await computeTopExpertise(env, userId)
		if (topExpertise.length > 0) result.topExpertise = topExpertise
	}

	return result
}

export async function setFeatured(
	env: Env,
	userId: number,
	keys: string[]
): Promise<SetFeaturedResult> {
	if (keys.length > config.gamification.featured.maxSlots) {
		return { ok: false, reason: "over_cap" }
	}

	const user = await env.DB.prepare("SELECT key_id FROM users WHERE id = ?")
		.bind(userId)
		.first<{ key_id: string }>()
	if (!user) throw new Error(`user ${userId} not found`)

	const earnedRows = await env.DB.prepare("SELECT badge_key FROM badge_awards WHERE user_id = ?")
		.bind(userId)
		.all<{ badge_key: string }>()
	const earnedKeys = new Set(earnedRows.results.map((r) => r.badge_key))
	const applicable = new Set(applicableKeys(user.key_id))
	for (const key of keys) {
		if (earnedKeys.has(key)) continue
		if (!applicable.has(key) || !(await DERIVATIONS[key](env, userId)).earned) {
			return { ok: false, reason: "unearned" }
		}
	}

	await env.DB.prepare("UPDATE users SET featured_badges = ? WHERE id = ?")
		.bind(JSON.stringify(keys), userId)
		.run()

	return { ok: true, gamification: await getUserBadges(env, user.key_id) }
}
