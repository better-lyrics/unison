import { config } from "@/config"
import { revokeConfidenceXpForLyrics } from "@/db/contribution-events"
import { evictFeedCaches } from "@/db/feed"
import { lapseCasesReportedBy } from "@/db/flags"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { lockRevisionAuthor, withdrawPendingSuggestionsBy } from "@/db/lyric-revisions"
import { invalidateCacheForAccount, invalidateCacheForLyric } from "@/db/lyrics"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import { recalculateScore } from "@/jobs/score-updater"
import type { Confidence, Env } from "@/types"

const log = new Logger("db")

export async function setBanned(env: Env, keyId: string, banned: boolean): Promise<boolean> {
	return (await setBannedMany(env, [keyId], banned)) > 0
}

export async function setBannedMany(env: Env, keyIds: string[], banned: boolean): Promise<number> {
	const users: { id: number; key_id: string }[] = []
	const voted = new Map<number, VotedLyric>()
	const { banChunkSize } = config.moderation
	for (let start = 0; start < keyIds.length; start += banChunkSize) {
		const chunk = await banChunk(env, keyIds.slice(start, start + banChunkSize), banned)
		users.push(...chunk.users)
		for (const user of chunk.users) await invalidateCacheForAccount(env, user.key_id)
		for (const lyric of chunk.voted)
			if (!voted.has(lyric.lyrics_id)) voted.set(lyric.lyrics_id, lyric)
	}
	if (users.length === 0) return 0

	const recalculated: VotedLyric[] = []
	for (const lyric of voted.values()) {
		try {
			await recalculateScore(env, lyric.lyrics_id, { waitForLock: true })
			recalculated.push(lyric)
		} catch (err) {
			log.error("ban recalculation failed", { lyricsId: lyric.lyrics_id, error: String(err) })
		}
	}
	if (banned) {
		await revokeDroppedConfidenceXp(env, recalculated, new Set(users.map((u) => u.id))).catch(
			(err) => log.error("ban xp revoke failed", { error: String(err) })
		)
	}
	if (banned) {
		const lapsed = await lapseCasesReportedBy(
			env,
			users.map((u) => u.id)
		).catch((err) => {
			log.error("ban case lapse failed", { error: String(err) })
			return [] as number[]
		})
		for (const lyricsId of lapsed) await invalidateCacheForLyric(env, lyricsId)
	}

	await evictFeedCaches(env)
	await invalidateCuratorLeaderboardCache(env)
	return users.length
}

interface VotedLyric {
	lyrics_id: number
	submitter_id: number | null
	confidence: Confidence
}

function banChunk(env: Env, keyIds: string[], banned: boolean) {
	return env.DB.transaction(async (tx) => {
		const found = await tx
			.prepare("SELECT id, key_id FROM users WHERE key_id = ANY(?::text[]) ORDER BY id")
			.bind(keyIds)
			.all<{ id: number; key_id: string }>()
		const rows = found.results
		const ids = rows.map((u) => u.id)
		if (banned) for (const user of rows) await lockRevisionAuthor(tx, user.id)
		await tx
			.prepare(
				`UPDATE users SET banned_at = CASE WHEN ? THEN COALESCE(banned_at, EXTRACT(EPOCH FROM NOW())::INTEGER) END
				 WHERE id = ANY(?::int[])`
			)
			.bind(banned, ids)
			.run()
		if (banned) for (const user of rows) await withdrawPendingSuggestionsBy(tx, user.id)
		const lyrics = await tx
			.prepare(
				`WITH voted AS (
					SELECT id FROM lyrics
					WHERE deleted_at IS NULL
						AND id IN (SELECT lyrics_id FROM votes WHERE user_id = ANY(?::int[]))
					ORDER BY id
					FOR UPDATE
				)
				UPDATE lyrics l SET score_gen = l.score_gen + 1
				FROM voted WHERE l.id = voted.id
				RETURNING l.id AS lyrics_id, l.submitter_id, l.confidence`
			)
			.bind(ids)
			.all<VotedLyric>()
		const voted = [...lyrics.results].sort((a, b) => a.lyrics_id - b.lyrics_id)
		return { users: rows, voted }
	})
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
		dropped.map((l) => ({ lyricsId: l.lyrics_id, submitterId: l.submitter_id, from: l.confidence }))
	)
}

export async function isBanned(db: D1Compat, userId: number): Promise<boolean> {
	const row = await db
		.prepare("SELECT 1 AS banned FROM users WHERE id = ? AND banned_at IS NOT NULL")
		.bind(userId)
		.first<{ banned: number }>()
	return row !== null
}
