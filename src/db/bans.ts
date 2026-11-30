import { revokeConfidenceXpForLyrics } from "@/db/contribution-events"
import { evictFeedCaches } from "@/db/feed"
import { lapseCasesReportedBy } from "@/db/flags"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { lockRevisionAuthor, withdrawPendingSuggestionsBy } from "@/db/lyric-revisions"
import { invalidateCacheForAccount, invalidateCacheForLyric } from "@/db/lyrics"
import type { D1Compat } from "@/infra/database"
import { recalculateScore } from "@/jobs/score-updater"
import type { Confidence, Env } from "@/types"

export async function setBanned(env: Env, keyId: string, banned: boolean): Promise<boolean> {
	return (await setBannedMany(env, [keyId], banned)) > 0
}

export async function setBannedMany(env: Env, keyIds: string[], banned: boolean): Promise<number> {
	if (keyIds.length === 0) return 0
	const { users, voted } = await env.DB.transaction(async (tx) => {
		const found = await tx
			.prepare("SELECT id, key_id FROM users WHERE key_id = ANY(?::text[]) ORDER BY id")
			.bind(keyIds)
			.all<{ id: number; key_id: string }>()
		const rows = found.results
		if (banned) for (const user of rows) await lockRevisionAuthor(tx, user.id)
		await tx
			.prepare(
				`UPDATE users SET banned_at = CASE WHEN ? THEN COALESCE(banned_at, EXTRACT(EPOCH FROM NOW())::INTEGER) END
				 WHERE id = ANY(?::int[])`
			)
			.bind(
				banned,
				rows.map((u) => u.id)
			)
			.run()
		if (banned) for (const user of rows) await withdrawPendingSuggestionsBy(tx, user.id)
		const lyrics = await tx
			.prepare(
				`SELECT DISTINCT v.lyrics_id, l.submitter_id, l.confidence FROM votes v
				JOIN lyrics l ON l.id = v.lyrics_id
				WHERE v.user_id = ANY(?::int[]) AND l.deleted_at IS NULL ORDER BY v.lyrics_id`
			)
			.bind(rows.map((u) => u.id))
			.all<VotedLyric>()
		return { users: rows, voted: lyrics.results }
	})
	if (users.length === 0) return 0

	const userIds = users.map((u) => u.id)
	for (const { lyrics_id } of voted) {
		await recalculateScore(env, lyrics_id, { waitForLock: true })
	}
	if (banned) await revokeDroppedConfidenceXp(env, voted, new Set(userIds))
	if (banned) {
		for (const lyricsId of await lapseCasesReportedBy(env, userIds)) {
			await invalidateCacheForLyric(env, lyricsId)
		}
	}

	for (const user of users) await invalidateCacheForAccount(env, user.key_id)
	await evictFeedCaches(env)
	await invalidateCuratorLeaderboardCache(env)
	return users.length
}

interface VotedLyric {
	lyrics_id: number
	submitter_id: number | null
	confidence: Confidence
}

const CONFIDENCE_RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 }

async function revokeDroppedConfidenceXp(
	env: Env,
	before: VotedLyric[],
	bannedIds: Set<number>
): Promise<void> {
	const thirdParty = before.filter((l) => l.submitter_id !== null && !bannedIds.has(l.submitter_id))
	if (thirdParty.length === 0) return
	const after = await env.DB.prepare("SELECT id, confidence FROM lyrics WHERE id = ANY(?::int[])")
		.bind(thirdParty.map((l) => l.lyrics_id))
		.all<{ id: number; confidence: Confidence }>()
	const now = new Map(after.results.map((r) => [r.id, r.confidence]))
	const dropped = thirdParty.filter((l) => {
		const current = now.get(l.lyrics_id)
		return current !== undefined && CONFIDENCE_RANK[current] < CONFIDENCE_RANK[l.confidence]
	})
	await revokeConfidenceXpForLyrics(
		env,
		dropped.map((l) => ({ lyricsId: l.lyrics_id, submitterId: l.submitter_id }))
	)
}

export async function isBanned(db: D1Compat, userId: number): Promise<boolean> {
	const row = await db
		.prepare("SELECT 1 AS banned FROM users WHERE id = ? AND banned_at IS NOT NULL")
		.bind(userId)
		.first<{ banned: number }>()
	return row !== null
}
