import { invalidateCacheForLyric } from "@/db/lyrics"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import { MARK_SCORE_STALE, recalculateScore } from "@/jobs/score-updater"
import type { Env } from "@/types"
import { updateUserAvgVote } from "./users"

const log = new Logger("db")

export function castVote(
	env: Env,
	lyricsId: number,
	userId: number,
	vote: 1 | -1
): Promise<{ success: boolean; message: string }> {
	return castVoteAttempt(env, lyricsId, userId, vote, true)
}

async function castVoteAttempt(
	env: Env,
	lyricsId: number,
	userId: number,
	vote: 1 | -1,
	retryOnConflict: boolean
): Promise<{ success: boolean; message: string }> {
	const lyrics = await env.DB.prepare(
		`SELECT submitter_id, deleted_at,
			EXISTS (SELECT 1 FROM users WHERE id = ? AND banned_at IS NOT NULL) AS voter_banned
		 FROM lyrics WHERE id = ?`
	)
		.bind(userId, lyricsId)
		.first<{ submitter_id: number | null; deleted_at: number | null; voter_banned: boolean }>()

	if (lyrics?.deleted_at != null) {
		return { success: false, message: "Lyrics no longer available" }
	}
	if (lyrics?.voter_banned) {
		return { success: true, message: "Vote recorded" }
	}

	const isSelfVote = lyrics?.submitter_id === userId ? 1 : 0

	const existing = await env.DB.prepare(
		"SELECT vote FROM votes WHERE lyrics_id = ? AND user_id = ?"
	)
		.bind(lyricsId, userId)
		.first<{ vote: number }>()

	if (existing) {
		if (existing.vote === vote) {
			return { success: false, message: "Already voted" }
		}

		const { written, gen } = await writeVote(env, lyricsId, (tx) =>
			tx
				.prepare(
					`UPDATE votes SET vote = ?, created_at = EXTRACT(EPOCH FROM NOW())::INTEGER
					WHERE lyrics_id = ? AND user_id = ? RETURNING 1 AS written`
				)
				.bind(vote, lyricsId, userId)
		)
		if (!written) {
			if (retryOnConflict) return castVoteAttempt(env, lyricsId, userId, vote, false)
			return { success: false, message: "Already voted" }
		}

		await invalidateCacheForLyric(env, lyricsId)
		await updateUserAvgVote(env, userId)
		await recalculateAfterVote(env, lyricsId, gen)
		log.info("vote changed", { lyricsId, userId, vote })
		return { success: true, message: "Vote updated" }
	}

	const { written, gen } = await writeVote(env, lyricsId, (tx) =>
		tx
			.prepare(
				`INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES (?, ?, ?, ?)
				ON CONFLICT (lyrics_id, user_id) DO NOTHING RETURNING 1 AS written`
			)
			.bind(lyricsId, userId, vote, isSelfVote)
	)
	if (!written) {
		if (retryOnConflict) return castVoteAttempt(env, lyricsId, userId, vote, false)
		return { success: false, message: "Already voted" }
	}

	await invalidateCacheForLyric(env, lyricsId)
	await updateUserAvgVote(env, userId)
	await recalculateAfterVote(env, lyricsId, gen)
	log.info("vote cast", { lyricsId, userId, vote, selfVote: !!isSelfVote })
	return { success: true, message: "Vote recorded" }
}

export async function getUserVote(
	env: Env,
	lyricsId: number,
	userId: number
): Promise<1 | -1 | null> {
	const row = await env.DB.prepare("SELECT vote FROM votes WHERE lyrics_id = ? AND user_id = ?")
		.bind(lyricsId, userId)
		.first<{ vote: number }>()
	return (row?.vote as 1 | -1) ?? null
}

export async function getUserVotesForIds(
	env: Env,
	lyricsIds: number[],
	userId: number
): Promise<Map<number, 1 | -1>> {
	if (lyricsIds.length === 0) return new Map()
	const placeholders = lyricsIds.map(() => "?").join(", ")
	const result = await env.DB.prepare(
		`SELECT lyrics_id, vote FROM votes WHERE user_id = ? AND lyrics_id IN (${placeholders})`
	)
		.bind(userId, ...lyricsIds)
		.all<{ lyrics_id: number; vote: number }>()
	const map = new Map<number, 1 | -1>()
	for (const row of result.results) {
		map.set(row.lyrics_id, row.vote as 1 | -1)
	}
	return map
}

export async function removeVote(
	env: Env,
	lyricsId: number,
	userId: number
): Promise<{ success: boolean; message: string }> {
	const existing = await env.DB.prepare(
		`SELECT v.vote
		 FROM votes v
		 JOIN lyrics l ON l.id = v.lyrics_id
		 WHERE v.lyrics_id = ? AND v.user_id = ?`
	)
		.bind(lyricsId, userId)
		.first<{ vote: number }>()

	if (!existing) {
		return { success: false, message: "No vote to remove" }
	}

	const { written, gen } = await writeVote(env, lyricsId, (tx) =>
		tx
			.prepare("DELETE FROM votes WHERE lyrics_id = ? AND user_id = ? RETURNING 1 AS written")
			.bind(lyricsId, userId)
	)
	if (!written) return { success: false, message: "No vote to remove" }

	await invalidateCacheForLyric(env, lyricsId)
	await updateUserAvgVote(env, userId)
	await recalculateAfterVote(env, lyricsId, gen)
	log.info("vote removed", { lyricsId, userId })
	return { success: true, message: "Vote removed" }
}

type Statement = ReturnType<D1Compat["prepare"]>

async function writeVote(
	env: Env,
	lyricsId: number,
	voteWrite: (tx: D1Compat) => Statement
): Promise<{ written: boolean; gen: string | null }> {
	return env.DB.transaction(async (tx) => {
		if (!(await voteWrite(tx).first())) return { written: false, gen: null }
		const row = await tx
			.prepare(
				`UPDATE lyrics SET updated_at = EXTRACT(EPOCH FROM NOW())::INTEGER, ${MARK_SCORE_STALE}
				WHERE id = ? RETURNING score_gen::text AS gen`
			)
			.bind(lyricsId)
			.first<{ gen: string }>()
		return { written: true, gen: row?.gen ?? null }
	})
}

async function recalculateAfterVote(env: Env, lyricsId: number, gen: string | null): Promise<void> {
	if (gen === null) return
	await recalculateScore(env, lyricsId, { marked: gen }).catch((err) =>
		log.error("vote recalculation failed", { lyricsId, error: String(err) })
	)
}
