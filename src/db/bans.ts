import { config } from "@/config"
import { recordBanSettlements } from "@/db/ban-settlements"
import { evictFeedCaches } from "@/db/feed"
import { lapseUnqualifiedCases, reopenCasesReportedBy } from "@/db/flags"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { lockRevisionAuthor, withdrawPendingSuggestionsBy } from "@/db/lyric-revisions"
import { invalidateCacheForAccount } from "@/db/lyrics"
import { NOW_EPOCH, autoActionable, freshKeyEndsAt } from "@/db/predicates"
import { type InvalidationSink, notifyInvalidated } from "@/db/serve-cache"
import { releaseStrikeKeys, releasedKeys } from "@/db/vote-strikes"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import { recordReleasedFillsFor } from "@/jobs/release-fresh-uploads"
import { recalculateProviderVotesOf, settleBans } from "@/jobs/score-updater"
import type { Env } from "@/types"

const log = new Logger("db")

const LIFTABLE = `NOT EXISTS (
	SELECT 1 FROM vote_strike_holds h WHERE h.user_id = users.id AND h.acted AND NOT h.released
)`

export type BanSource = "edge"

interface BanOptions {
	cohortId?: number
	cohortBansOnly?: boolean
	source?: BanSource
	sourceBansOnly?: BanSource
}

export async function setBanned(
	env: Env,
	keyId: string,
	banned: boolean,
	opts: Pick<BanOptions, "source"> = {}
): Promise<boolean> {
	return (await setBannedMany(env, [keyId], banned, opts)) > 0
}

export async function setBannedMany(
	env: Env,
	keyIds: string[],
	banned: boolean,
	opts: BanOptions = {}
): Promise<number> {
	let count = 0
	const userIds: number[] = []
	const releasedWhileBanned: number[] = []
	const now = Math.floor(Date.now() / 1000)
	const lyricsIds = new Set<number>()
	const invalidated: InvalidationSink = new Map()
	const { banChunkSize } = config.moderation
	try {
		for (let start = 0; start < keyIds.length; start += banChunkSize) {
			const chunk = await banChunk(env, keyIds.slice(start, start + banChunkSize), banned, opts)
			count += chunk.users.length
			userIds.push(...chunk.users.map((u) => u.id))
			if (!banned) {
				for (const u of chunk.users) {
					const until = Number(u.fresh_until)
					if (
						u.banned_at !== null &&
						until > Number(u.banned_at) - config.freshKey.releaseLookbackSec &&
						until <= now
					) {
						releasedWhileBanned.push(u.id)
					}
				}
			}
			for (const user of chunk.users) await invalidateCacheForAccount(env, user.key_id, invalidated)
			const inFlight = await recordBanSettlements(
				env.DB,
				chunk.users.map((u) => u.id),
				{ banned, uncoveredOnly: true }
			)
			for (const id of [...chunk.lyricsIds, ...inFlight]) lyricsIds.add(id)
		}
	} finally {
		if (count > 0 && (await needsFollowUp(env, opts, userIds, lyricsIds, invalidated))) {
			await recheckReportCases(env, userIds, banned)
			await finishBan(
				env,
				[...lyricsIds].sort((a, b) => a - b),
				invalidated,
				releasedWhileBanned
			)
		}
		// Provider votes stop (or start) counting now, not at the next drift check.
		if (count > 0) {
			await recalculateProviderVotesOf(env, userIds).catch((err) =>
				log.error("ban follow-up failed", { step: "provider entries", error: String(err) })
			)
		}
	}
	return count
}

async function needsFollowUp(
	env: Env,
	opts: BanOptions,
	userIds: number[],
	lyricsIds: Set<number>,
	invalidated: InvalidationSink
): Promise<boolean> {
	if (!opts.source || lyricsIds.size > 0 || invalidated.size > 0) return true
	return env.DB.prepare("SELECT 1 AS filed FROM reports WHERE user_id = ANY(?::int[]) LIMIT 1")
		.bind(userIds)
		.first<{ filed: number }>()
		.then(
			(row) => row !== null,
			(err) => {
				log.error("ban follow-up check failed", { error: String(err) })
				return true
			}
		)
}

async function finishBan(
	env: Env,
	lyricsIds: number[],
	invalidated: InvalidationSink,
	unbannedIds: number[]
): Promise<void> {
	const steps: [string, () => Promise<unknown>][] = [
		["settle", () => settleBans(env, lyricsIds, invalidated)],
		["released fills", () => recordReleasedFillsFor(env, unbannedIds)],
		["feed eviction", () => evictFeedCaches(env)],
		["leaderboard eviction", () => invalidateCuratorLeaderboardCache(env)],
	]
	for (const [step, run] of steps) {
		await run().catch((err) => log.error("ban follow-up failed", { step, error: String(err) }))
	}
	notifyInvalidated(env, invalidated)
}

function banChunk(env: Env, keyIds: string[], banned: boolean, opts: BanOptions) {
	const cohortId = opts.cohortId ?? null
	const cohortBansOnly = opts.cohortBansOnly ?? false
	const source = opts.source ?? null
	return env.DB.transaction(async (tx) => {
		const found = await tx
			.prepare(
				`SELECT id, key_id, banned_at, ${freshKeyEndsAt("users")} AS fresh_until
				FROM users WHERE key_id = ANY(?::text[])
				${cohortBansOnly ? "AND ban_cohort_id IS NOT NULL" : ""}
				AND (?::text IS NULL OR (ban_source = ?::text AND ${LIFTABLE}))
				${source === null ? "" : `AND ${autoActionable("users")}`}
				ORDER BY id FOR NO KEY UPDATE`
			)
			.bind(keyIds, opts.sourceBansOnly ?? null, opts.sourceBansOnly ?? null)
			.all<{ id: number; key_id: string; banned_at: number | null; fresh_until: number }>()
		let users = found.results
		if (banned && cohortId !== null) {
			if (!(await cohortStillOpen(tx, cohortId))) return { users: [], lyricsIds: [] }
			const released = await releasedKeys(
				tx,
				users.map((u) => u.id),
				cohortId
			)
			users = users.filter((u) => !released.has(u.id))
		}
		const ids = users.map((u) => u.id)
		if (banned) for (const user of users) await lockRevisionAuthor(tx, user.id)
		if (source === null && !opts.sourceBansOnly && (!banned || cohortId === null)) {
			await releaseStrikeKeys(tx, ids, { banCohortFamilyOnly: cohortBansOnly })
		}
		await tx
			.prepare(
				`UPDATE users SET ban_cohort_id = CASE WHEN ? AND banned_at IS NOT NULL
					AND (?::int IS NOT NULL OR ?::text IS NOT NULL) THEN ban_cohort_id ELSE ?::int END
				WHERE id = ANY(?::int[]) AND ban_cohort_id IS DISTINCT FROM CASE WHEN ? AND banned_at IS NOT NULL
					AND (?::int IS NOT NULL OR ?::text IS NOT NULL) THEN ban_cohort_id ELSE ?::int END`
			)
			.bind(
				banned,
				cohortId,
				source,
				banned ? cohortId : null,
				ids,
				banned,
				cohortId,
				source,
				banned ? cohortId : null
			)
			.run()
		if (!banned) {
			await tx
				.prepare(
					`UPDATE users SET auto_action_cleared_at = ${NOW_EPOCH}
					WHERE id = ANY(?::int[]) AND banned_at IS NOT NULL AND (ban_source IS NOT NULL OR ?::boolean)`
				)
				.bind(ids, cohortId === null && !cohortBansOnly)
				.run()
		}
		await tx
			.prepare(
				`UPDATE users SET ban_source = CASE WHEN ? AND banned_at IS NOT NULL
					AND (?::int IS NOT NULL OR ?::text IS NOT NULL) THEN ban_source ELSE ?::text END
				WHERE id = ANY(?::int[]) AND ban_source IS DISTINCT FROM CASE WHEN ? AND banned_at IS NOT NULL
					AND (?::int IS NOT NULL OR ?::text IS NOT NULL) THEN ban_source ELSE ?::text END`
			)
			.bind(
				banned,
				cohortId,
				source,
				banned ? source : null,
				ids,
				banned,
				cohortId,
				source,
				banned ? source : null
			)
			.run()
		await tx
			.prepare(
				`UPDATE users SET banned_at = CASE WHEN ? THEN COALESCE(banned_at, EXTRACT(EPOCH FROM NOW())::INTEGER) END
				 WHERE id = ANY(?::int[])`
			)
			.bind(banned, ids)
			.run()
		const lyricsIds = await recordBanSettlements(tx, ids, { banned })
		if (banned && source === null)
			for (const user of users) await withdrawPendingSuggestionsBy(tx, user.id)
		return { users, lyricsIds }
	})
}

async function cohortStillOpen(tx: D1Compat, cohortId: number): Promise<boolean> {
	const strike = await tx
		.prepare("SELECT 1 AS open FROM vote_strikes WHERE id = ? AND undone_at IS NULL FOR SHARE")
		.bind(cohortId)
		.first<{ open: number }>()
	return strike !== null
}

async function recheckReportCases(env: Env, userIds: number[], banned: boolean): Promise<void> {
	try {
		if (banned) await lapseUnqualifiedCases(env)
		else await reopenCasesReportedBy(env, userIds)
	} catch (err) {
		log.error("ban report case recheck failed", { error: String(err) })
	}
}

export interface SourceBanGroup {
	day: string
	keys: number
	firstAt: number
	lastAt: number
}

const BAN_DAY = "to_char(to_timestamp(banned_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD')"

export async function listSourceBans(env: Env, source: BanSource): Promise<SourceBanGroup[]> {
	const { results } = await env.DB.prepare(
		`SELECT ${BAN_DAY} AS day, COUNT(*)::int AS keys, MIN(banned_at) AS first_at, MAX(banned_at) AS last_at
		FROM users WHERE ban_source = ? AND banned_at IS NOT NULL AND ${LIFTABLE}
		GROUP BY 1 ORDER BY 1 DESC`
	)
		.bind(source)
		.all<{ day: string; keys: number; first_at: number; last_at: number }>()
	return results.map((r) => ({
		day: r.day,
		keys: Number(r.keys),
		firstAt: Number(r.first_at),
		lastAt: Number(r.last_at),
	}))
}

export async function liftSourceBans(env: Env, source: BanSource, day: string): Promise<number> {
	const { results } = await env.DB.prepare(
		`SELECT key_id FROM users WHERE ban_source = ? AND banned_at IS NOT NULL AND ${BAN_DAY} = ?
		ORDER BY id`
	)
		.bind(source, day)
		.all<{ key_id: string }>()
	if (results.length === 0) return 0
	return setBannedMany(
		env,
		results.map((r) => r.key_id),
		false,
		{ sourceBansOnly: source }
	)
}

export async function isBanned(db: D1Compat, userId: number): Promise<boolean> {
	const row = await db
		.prepare("SELECT 1 AS banned FROM users WHERE id = ? AND banned_at IS NOT NULL")
		.bind(userId)
		.first<{ banned: number }>()
	return row !== null
}
