import { config } from "@/config"
import { evictFeedCaches } from "@/db/feed"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { invalidateCacheForAccount } from "@/db/lyrics"
import { NOW_EPOCH, SUPPORTER_LEVEL_PREDICATE } from "@/db/predicates"
import { type MembershipState, SUPPORTER_KEY } from "@/db/supporter-standing"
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
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (bmc_membership_id) DO UPDATE SET
			supporter_email = COALESCE(EXCLUDED.supporter_email, supporters.supporter_email),
			supporter_name = COALESCE(EXCLUDED.supporter_name, supporters.supporter_name),
			level_name = COALESCE(EXCLUDED.level_name, supporters.level_name),
			status = EXCLUDED.status,
			started_at = COALESCE(supporters.started_at, EXCLUDED.started_at),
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
			m.currentPeriodEnd,
			m.eventAt
		)
		.first<{ user_id: number | null }>()
	return row?.user_id ?? null
}

export async function evictSupporterCaches(env: Env, userIds: number[]): Promise<void> {
	if (userIds.length === 0) return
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
	if (!raw) return null
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		return null
	}
	if (!Array.isArray(parsed) || parsed.length === 0 || parsed.includes(SUPPORTER_KEY)) return null
	return JSON.stringify([SUPPORTER_KEY, ...parsed].slice(0, config.gamification.featured.maxSlots))
}

export async function linkSupporter(
	env: Env,
	membershipId: string,
	keyId: string
): Promise<LinkResult> {
	const result = await env.DB.transaction(async (tx): Promise<LinkResult | number> => {
		const user = await tx
			.prepare("SELECT id, featured_badges FROM users WHERE key_id = ? FOR UPDATE")
			.bind(keyId)
			.first<{ id: number; featured_badges: string | null }>()
		if (!user) return "no_user"
		const linked = await tx
			.prepare(
				`UPDATE supporters SET user_id = ?, updated_at = ${NOW_EPOCH}
				WHERE bmc_membership_id = ? RETURNING id`
			)
			.bind(user.id, membershipId)
			.first<{ id: number }>()
		if (!linked) return "no_membership"
		const featured = featuredWithSupporter(user.featured_badges)
		if (featured) {
			await tx
				.prepare("UPDATE users SET featured_badges = ? WHERE id = ?")
				.bind(featured, user.id)
				.run()
		}
		return user.id
	})
	if (typeof result !== "number") return result
	await evictSupporterCaches(env, [result])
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
	if (!row) return false
	if (row.user_id != null) await evictSupporterCaches(env, [row.user_id])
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

export async function refreshMembership(
	env: Env,
	r: { membershipId: string; status: string; currentPeriodEnd: number | null; eventAt: number }
): Promise<number | null | undefined> {
	const row = await env.DB.prepare(
		`UPDATE supporters SET status = ?, current_period_end = COALESCE(?, current_period_end),
			event_at = ?, updated_at = ${NOW_EPOCH}
		WHERE bmc_membership_id = ? AND event_at <= ?
		RETURNING user_id`
	)
		.bind(r.status, r.currentPeriodEnd, r.eventAt, r.membershipId, r.eventAt)
		.first<{ user_id: number | null }>()
	if (!row) return undefined
	return row.user_id
}
