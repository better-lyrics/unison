import { evictFeedCaches } from "@/db/feed"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { lockRevisionAuthor, withdrawPendingSuggestionsBy } from "@/db/lyric-revisions"
import { invalidateCacheForAccount } from "@/db/lyrics"
import type { D1Compat } from "@/infra/database"
import { recalculateScore } from "@/jobs/score-updater"
import type { Env } from "@/types"

export async function setBanned(env: Env, keyId: string, banned: boolean): Promise<boolean> {
	return (await setBannedMany(env, [keyId], banned)) > 0
}

export async function setBannedMany(env: Env, keyIds: string[], banned: boolean): Promise<number> {
	if (keyIds.length === 0) return 0
	const users = await env.DB.transaction(async (tx) => {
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
		return rows
	})
	if (users.length === 0) return 0

	const voted = await env.DB.prepare(
		"SELECT DISTINCT lyrics_id FROM votes WHERE user_id = ANY(?::int[]) ORDER BY lyrics_id"
	)
		.bind(users.map((u) => u.id))
		.all<{ lyrics_id: number }>()
	for (const { lyrics_id } of voted.results) await recalculateScore(env, lyrics_id)

	for (const user of users) await invalidateCacheForAccount(env, user.key_id)
	await evictFeedCaches(env)
	await invalidateCuratorLeaderboardCache(env)
	return users.length
}

export async function isBanned(db: D1Compat, userId: number): Promise<boolean> {
	const row = await db
		.prepare("SELECT 1 AS banned FROM users WHERE id = ? AND banned_at IS NOT NULL")
		.bind(userId)
		.first<{ banned: number }>()
	return row !== null
}
