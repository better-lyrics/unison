import { config } from "@/config"
import { recordBanSettlements } from "@/db/ban-settlements"
import { evictFeedCaches } from "@/db/feed"
import { lapseUnqualifiedCases, reopenCasesReportedBy } from "@/db/flags"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { lockRevisionAuthor, withdrawPendingSuggestionsBy } from "@/db/lyric-revisions"
import { invalidateCacheForAccount } from "@/db/lyrics"
import { freshKeyEndsAt } from "@/db/predicates"
import { releaseStrikeKeys, releasedKeys } from "@/db/vote-strikes"
import { notifyLyricsInvalidated } from "@/infra/blyrics-api"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import { recordReleasedFillsFor } from "@/jobs/release-fresh-uploads"
import { settleBans } from "@/jobs/score-updater"
import type { Env } from "@/types"

const log = new Logger("db")

export async function setBanned(env: Env, keyId: string, banned: boolean): Promise<boolean> {
	return (await setBannedMany(env, [keyId], banned)) > 0
}

export async function setBannedMany(
	env: Env,
	keyIds: string[],
	banned: boolean,
	opts: { cohortId?: number; cohortBansOnly?: boolean } = {}
): Promise<number> {
	let count = 0
	const userIds: number[] = []
	const releasedWhileBanned: number[] = []
	const now = Math.floor(Date.now() / 1000)
	const lyricsIds = new Set<number>()
	const invalidated = new Set<string>()
	const { banChunkSize } = config.moderation
	try {
		for (let start = 0; start < keyIds.length; start += banChunkSize) {
			const chunk = await banChunk(
				env,
				keyIds.slice(start, start + banChunkSize),
				banned,
				opts.cohortId ?? null,
				opts.cohortBansOnly ?? false
			)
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
		if (count > 0) {
			await recheckReportCases(env, userIds, banned)
			await finishBan(
				env,
				[...lyricsIds].sort((a, b) => a - b),
				invalidated,
				releasedWhileBanned
			)
		}
	}
	return count
}

async function finishBan(
	env: Env,
	lyricsIds: number[],
	invalidated: Set<string>,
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
	notifyLyricsInvalidated(env, [...invalidated])
}

function banChunk(
	env: Env,
	keyIds: string[],
	banned: boolean,
	cohortId: number | null,
	cohortBansOnly: boolean
) {
	return env.DB.transaction(async (tx) => {
		const found = await tx
			.prepare(
				`SELECT id, key_id, banned_at, ${freshKeyEndsAt("users")} AS fresh_until
				FROM users WHERE key_id = ANY(?::text[])
				${cohortBansOnly ? "AND ban_cohort_id IS NOT NULL" : ""} ORDER BY id FOR NO KEY UPDATE`
			)
			.bind(keyIds)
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
		if (!banned || cohortId === null) {
			await releaseStrikeKeys(tx, ids, { banCohortFamilyOnly: cohortBansOnly })
		}
		await tx
			.prepare(
				`UPDATE users SET ban_cohort_id = CASE WHEN ? AND banned_at IS NOT NULL AND ?::int IS NOT NULL
					THEN ban_cohort_id ELSE ?::int END
				WHERE id = ANY(?::int[]) AND ban_cohort_id IS DISTINCT FROM
					CASE WHEN ? AND banned_at IS NOT NULL AND ?::int IS NOT NULL THEN ban_cohort_id ELSE ?::int END`
			)
			.bind(
				banned,
				cohortId,
				banned ? cohortId : null,
				ids,
				banned,
				cohortId,
				banned ? cohortId : null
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
		if (banned) for (const user of users) await withdrawPendingSuggestionsBy(tx, user.id)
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

export async function isBanned(db: D1Compat, userId: number): Promise<boolean> {
	const row = await db
		.prepare("SELECT 1 AS banned FROM users WHERE id = ? AND banned_at IS NOT NULL")
		.bind(userId)
		.first<{ banned: number }>()
	return row !== null
}
