import { config } from "@/config"
import { parseStoredFeatured } from "@/db/badge-summary"
import { evictFeedCaches } from "@/db/feed"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { invalidateCacheForAccount } from "@/db/lyrics"
import { NOW_EPOCH, SUPPORTER_ACTIVE_PREDICATE, SUPPORTER_LEVEL_PREDICATE } from "@/db/predicates"
import {
	type MembershipState,
	SUPPORTER_KEY,
	SUPPORTER_STANDING_JOIN,
} from "@/db/supporter-standing"
import { displayNameFor } from "@/db/users"
import type { BmcSubscription } from "@/infra/bmc"
import type { Env } from "@/types"

export interface SupporterRow {
	bmcMembershipId: string
	supporterName: string | null
	supporterEmail: string | null
	levelName: string | null
	status: string
	startedAt: number | null
	currentPeriodEnd: number | null
	keyId: string | null
}

export type LinkResult = "linked" | "no_membership" | "no_user"

const toNumber = (v: number | string | null): number | null => (v == null ? null : Number(v))

export async function upsertMembership(env: Env, m: MembershipState): Promise<number | null> {
	const row = await env.DB.prepare(
		`INSERT INTO supporters (bmc_membership_id, supporter_email, supporter_name, level_name, status,
			started_at, current_period_end, event_at)
		VALUES (?, ?, ?, ?, ?, COALESCE(?::integer, NULLIF(?::integer, 0)), ?, ?)
		ON CONFLICT (bmc_membership_id) DO UPDATE SET
			supporter_email = COALESCE(EXCLUDED.supporter_email, supporters.supporter_email),
			supporter_name = COALESCE(EXCLUDED.supporter_name, supporters.supporter_name),
			level_name = COALESCE(EXCLUDED.level_name, supporters.level_name),
			status = EXCLUDED.status,
			started_at = COALESCE(supporters.started_at, EXCLUDED.started_at, NULLIF(EXCLUDED.event_at, 0)),
			current_period_end = COALESCE(EXCLUDED.current_period_end, supporters.current_period_end),
			event_at = EXCLUDED.event_at,
			updated_at = ${NOW_EPOCH}
		WHERE EXCLUDED.event_at >= supporters.event_at
		RETURNING user_id`
	)
		.bind(
			m.membershipId,
			m.email,
			m.name,
			m.levelName,
			m.status,
			m.startedAt,
			m.eventAt,
			m.currentPeriodEnd,
			m.eventAt
		)
		.first<{ user_id: number | null }>()
	return row?.user_id ?? null
}

const CREDITS_KEY = "supporters:credits"

export interface CreditedSupporter {
	name: string
	handle: string | null
	keyId: string
	url: string
}

interface CreditRow {
	key_id: string
	nickname: string | null
	nickname_lower: string | null
	ends_at: number | string
}

export async function listCreditedSupporters(env: Env): Promise<CreditedSupporter[]> {
	const cached = await env.CACHE.get(CREDITS_KEY)
	if (cached) return JSON.parse(cached) as CreditedSupporter[]
	const rows = await env.DB.prepare(
		`SELECT u.key_id, u.nickname, u.nickname_lower, MIN(s.current_period_end) AS ends_at
		 FROM supporters s JOIN users u ON u.id = s.user_id
		 WHERE ${SUPPORTER_ACTIVE_PREDICATE} AND u.banned_at IS NULL
		 GROUP BY u.id
		 ORDER BY MIN(s.started_at) ASC NULLS LAST, u.id`
	).all<CreditRow>()
	const credits = rows.results.map((row) => ({
		name: displayNameFor(row.key_id, row.nickname),
		handle: row.nickname_lower,
		keyId: row.key_id,
		url: `${config.og.siteOrigin}${row.nickname_lower ? `/u/${row.nickname_lower}` : `/curator/${row.key_id}`}`,
	}))
	const { creditsCacheSeconds } = config.supporters
	const firstEnd = Math.min(...rows.results.map((row) => Number(row.ends_at)))
	const untilLapse = firstEnd - Math.floor(Date.now() / 1000)
	const ttl = Math.max(60, Math.min(creditsCacheSeconds, untilLapse))
	await env.CACHE.put(CREDITS_KEY, JSON.stringify(credits), { expirationTtl: ttl })
	return credits
}

export async function evictSupporterCaches(env: Env, userIds: number[]): Promise<void> {
	if (userIds.length === 0) return
	await env.CACHE.delete(CREDITS_KEY)
	const rows = await env.DB.prepare("SELECT key_id FROM users WHERE id = ANY(?)")
		.bind(userIds)
		.all<{ key_id: string }>()
	for (const { key_id } of rows.results) await invalidateCacheForAccount(env, key_id)
	await invalidateCuratorLeaderboardCache(env)
	await evictFeedCaches(env)
}

export async function applyMembership(env: Env, m: MembershipState): Promise<void> {
	const userId = await upsertMembership(env, m)
	if (userId != null) await evictSupporterCaches(env, [userId])
}

function featuredWithSupporter(raw: string | null): string | null {
	const keys = parseStoredFeatured(raw)
	if (keys.length === 0 || keys.includes(SUPPORTER_KEY)) return null
	return JSON.stringify([SUPPORTER_KEY, ...keys].slice(0, config.gamification.featured.maxSlots))
}

export async function linkSupporter(
	env: Env,
	membershipId: string,
	keyId: string
): Promise<LinkResult> {
	const result = await env.DB.transaction(async (tx): Promise<LinkResult | number[]> => {
		const user = await tx
			.prepare("SELECT id, featured_badges FROM users WHERE key_id = ? FOR UPDATE")
			.bind(keyId)
			.first<{ id: number; featured_badges: string | null }>()
		if (!user) return "no_user"
		const linked = await tx
			.prepare(
				`UPDATE supporters s SET user_id = ?, updated_at = ${NOW_EPOCH}
				FROM supporters old
				WHERE old.id = s.id AND s.bmc_membership_id = ?
				RETURNING old.user_id`
			)
			.bind(user.id, membershipId)
			.first<{ user_id: number | null }>()
		if (!linked) return "no_membership"
		const standing = await tx
			.prepare(`SELECT st.supporter_active FROM users u ${SUPPORTER_STANDING_JOIN} WHERE u.id = ?`)
			.bind(user.id)
			.first<{ supporter_active: boolean | null }>()
		const featured =
			standing?.supporter_active === true ? featuredWithSupporter(user.featured_badges) : null
		if (featured) {
			await tx
				.prepare("UPDATE users SET featured_badges = ? WHERE id = ?")
				.bind(featured, user.id)
				.run()
		}
		const previous = linked.user_id == null ? null : Number(linked.user_id)
		return previous == null || previous === user.id ? [user.id] : [user.id, previous]
	})
	if (!Array.isArray(result)) return result
	await evictSupporterCaches(env, result)
	return "linked"
}

export async function unlinkSupporter(env: Env, membershipId: string): Promise<boolean> {
	const row = await env.DB.prepare(
		`UPDATE supporters s SET user_id = NULL, updated_at = ${NOW_EPOCH}
		FROM supporters old
		WHERE old.id = s.id AND s.bmc_membership_id = ?
		RETURNING old.user_id`
	)
		.bind(membershipId)
		.first<{ user_id: number | null }>()
	if (row?.user_id == null) return false
	await evictSupporterCaches(env, [row.user_id])
	return true
}

export async function listSupporters(env: Env): Promise<SupporterRow[]> {
	const rows = await env.DB.prepare(
		`SELECT s.bmc_membership_id, s.supporter_name, s.supporter_email, s.level_name, s.status,
			s.started_at, s.current_period_end, u.key_id
		FROM supporters s LEFT JOIN users u ON u.id = s.user_id
		ORDER BY s.updated_at DESC, s.id DESC`
	).all<{
		bmc_membership_id: string
		supporter_name: string | null
		supporter_email: string | null
		level_name: string | null
		status: string
		started_at: number | string | null
		current_period_end: number | string | null
		key_id: string | null
	}>()
	return rows.results.map((r) => ({
		bmcMembershipId: r.bmc_membership_id,
		supporterName: r.supporter_name,
		supporterEmail: r.supporter_email,
		levelName: r.level_name,
		status: r.status,
		startedAt: toNumber(r.started_at),
		currentPeriodEnd: toNumber(r.current_period_end),
		keyId: r.key_id,
	}))
}

export async function usersWhosePeriodEnded(env: Env, sinceEpoch: number): Promise<number[]> {
	const rows = await env.DB.prepare(
		`SELECT DISTINCT s.user_id FROM supporters s
		WHERE s.user_id IS NOT NULL AND ${SUPPORTER_LEVEL_PREDICATE}
			AND s.current_period_end > ? AND s.current_period_end <= ${NOW_EPOCH}`
	)
		.bind(sinceEpoch)
		.all<{ user_id: number }>()
	return rows.results.map((r) => Number(r.user_id))
}

const levelNameFor = (levelId: string | null): string | null =>
	levelId === null ? null : (config.supporters.levels[levelId] ?? null)

const earnsBadge = (levelName: string | null): levelName is string =>
	levelName !== null && config.supporters.badgeLevels.includes(levelName)

async function createFromSubscription(
	env: Env,
	r: BmcSubscription
): Promise<{ outcome: RefreshOutcome; userId: number | null }> {
	const levelName = levelNameFor(r.levelId)
	if (!earnsBadge(levelName)) return { outcome: "missing", userId: null }
	const userId = await upsertMembership(env, {
		membershipId: r.membershipId,
		email: null,
		name: r.name,
		levelName,
		status: r.paused ? "paused" : r.status,
		startedAt: r.startedAt,
		currentPeriodEnd: r.currentPeriodEnd,
		eventAt: 0,
	})
	return { outcome: "created", userId }
}

export type RefreshOutcome = "created" | "missing" | "unchanged" | "changed"

export async function refreshMembership(
	env: Env,
	r: BmcSubscription
): Promise<{ outcome: RefreshOutcome; userId: number | null }> {
	const row = await env.DB.prepare(
		`SELECT id, status, level_name, current_period_end, event_at, user_id
		FROM supporters WHERE bmc_membership_id = ?`
	)
		.bind(r.membershipId)
		.first<{
			id: number
			status: string
			level_name: string | null
			current_period_end: number | string | null
			event_at: number | string
			user_id: number | null
		}>()
	if (!row) return createFromSubscription(env, r)
	const userId = row.user_id == null ? null : Number(row.user_id)
	const snapshotIsNewer = Number(row.event_at) <= r.fetchedAt
	const status = snapshotIsNewer ? (r.paused ? "paused" : r.status) : row.status
	const levelName = (snapshotIsNewer && levelNameFor(r.levelId)) || row.level_name
	const storedEnd = toNumber(row.current_period_end)
	const periodEnd =
		r.currentPeriodEnd !== null && storedEnd !== null
			? Math.max(r.currentPeriodEnd, storedEnd)
			: (r.currentPeriodEnd ?? storedEnd)
	if (row.status === status && row.level_name === levelName && periodEnd === storedEnd)
		return { outcome: "unchanged", userId }
	await env.DB.prepare(
		`UPDATE supporters SET
			status = CASE WHEN event_at <= ? THEN ? ELSE status END,
			level_name = CASE WHEN event_at <= ? THEN ? ELSE level_name END,
			current_period_end = GREATEST(current_period_end, ?), updated_at = ${NOW_EPOCH}
		WHERE id = ?`
	)
		.bind(r.fetchedAt, status, r.fetchedAt, levelName, periodEnd, row.id)
		.run()
	return { outcome: "changed", userId }
}
