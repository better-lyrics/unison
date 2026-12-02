import { dropCacheForLyric, refreshCacheForLyric } from "@/db/lyrics"
import { NOW_EPOCH } from "@/db/predicates"
import { spendVoteBudget } from "@/db/vote-budget"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import { MARK_SCORE_STALE, recalculateScore } from "@/jobs/score-updater"
import type { Env } from "@/types"
import { updateUserAvgVote } from "./users"

const log = new Logger("db")

export interface CastVoteResult {
	success: boolean
	message: string
	countsAt: number | null
}

export function castVote(
	env: Env,
	lyricsId: number,
	userId: number,
	vote: 1 | -1
): Promise<CastVoteResult> {
	return castVoteAttempt(env, lyricsId, userId, vote, true)
}

async function castVoteAttempt(
	env: Env,
	lyricsId: number,
	userId: number,
	vote: 1 | -1,
	retryOnConflict: boolean
): Promise<CastVoteResult> {
	const lyrics = await env.DB.prepare("SELECT submitter_id, deleted_at FROM lyrics WHERE id = ?")
		.bind(lyricsId)
		.first<{ submitter_id: number | null; deleted_at: number | null }>()

	if (lyrics?.deleted_at != null) {
		return { success: false, message: "Lyrics no longer available", countsAt: null }
	}

	const isSelfVote = lyrics?.submitter_id === userId ? 1 : 0
	const holdVote = async (tx: D1Compat): Promise<number | null> => {
		if (isSelfVote) return null
		const release = await spendVoteBudget(tx, userId, lyricsId, vote)
		const row = await tx
			.prepare(
				`UPDATE votes SET counts_at = GREATEST(counts_at, ?::int) WHERE lyrics_id = ? AND user_id = ?
				RETURNING CASE WHEN counts_at > ${NOW_EPOCH} THEN counts_at END AS held_until`
			)
			.bind(release, lyricsId, userId)
			.first<{ held_until: number | null }>()
		return row?.held_until == null ? null : Number(row.held_until)
	}

	const existing = await env.DB.prepare(
		"SELECT vote FROM votes WHERE lyrics_id = ? AND user_id = ?"
	)
		.bind(lyricsId, userId)
		.first<{ vote: number }>()

	if (existing) {
		if (existing.vote === vote) {
			return { success: false, message: "Already voted", countsAt: null }
		}

		const { written, gen, countsAt } = await writeVote(env, lyricsId, async (tx) => {
			const row = await tx
				.prepare(
					`UPDATE votes SET vote = ?, created_at = EXTRACT(EPOCH FROM NOW())::INTEGER
					WHERE lyrics_id = ? AND user_id = ? RETURNING 1 AS written`
				)
				.bind(vote, lyricsId, userId)
				.first()
			return row ? holdVote(tx) : false
		})
		if (!written) {
			if (retryOnConflict) return castVoteAttempt(env, lyricsId, userId, vote, false)
			return { success: false, message: "Already voted", countsAt: null }
		}

		await updateUserAvgVote(env, userId)
		await recalculateAfterVote(env, lyricsId, gen)
		log.info("vote changed", { lyricsId, userId, vote, countsAt })
		return { success: true, message: "Vote updated", countsAt }
	}

	const { written, gen, countsAt } = await writeVote(env, lyricsId, async (tx) => {
		const row = await tx
			.prepare(
				`INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES (?, ?, ?, ?)
				ON CONFLICT (lyrics_id, user_id) DO NOTHING RETURNING 1 AS written`
			)
			.bind(lyricsId, userId, vote, isSelfVote)
			.first()
		return row ? holdVote(tx) : false
	})
	if (!written) {
		if (retryOnConflict) return castVoteAttempt(env, lyricsId, userId, vote, false)
		return { success: false, message: "Already voted", countsAt: null }
	}

	await updateUserAvgVote(env, userId)
	await recalculateAfterVote(env, lyricsId, gen)
	log.info("vote cast", { lyricsId, userId, vote, selfVote: !!isSelfVote, countsAt })
	return { success: true, message: "Vote recorded", countsAt }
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

	const { written, gen } = await writeVote(env, lyricsId, async (tx) => {
		const row = await tx
			.prepare("DELETE FROM votes WHERE lyrics_id = ? AND user_id = ? RETURNING 1 AS written")
			.bind(lyricsId, userId)
			.first()
		return row ? null : false
	})
	if (!written) return { success: false, message: "No vote to remove" }

	await updateUserAvgVote(env, userId)
	await recalculateAfterVote(env, lyricsId, gen)
	log.info("vote removed", { lyricsId, userId })
	return { success: true, message: "Vote removed" }
}

// voteWrite returns false when nothing was written, else when the vote counts (null for now).
async function writeVote(
	env: Env,
	lyricsId: number,
	voteWrite: (tx: D1Compat) => Promise<number | null | false>
): Promise<{ written: boolean; gen: string | null; countsAt: number | null }> {
	return env.DB.transaction(async (tx) => {
		const countsAt = await voteWrite(tx)
		if (countsAt === false) return { written: false, gen: null, countsAt: null }
		const row = await tx
			.prepare(
				`UPDATE lyrics SET updated_at = EXTRACT(EPOCH FROM NOW())::INTEGER, ${MARK_SCORE_STALE}
				WHERE id = ? RETURNING score_gen::text AS gen`
			)
			.bind(lyricsId)
			.first<{ gen: string }>()
		return { written: true, gen: row?.gen ?? null, countsAt }
	})
}

// The recalculation refreshes the caches only when the served score or hide moved, so a held vote
// (fresh key, over budget) never reaches the Worker.
// The recalculation pushes the lyric's videos to the Worker only when something served moved. Unison's
// own copies are dropped either way: it is cheap, and it heals a copy a missed refresh left behind.
async function recalculateAfterVote(env: Env, lyricsId: number, gen: string | null): Promise<void> {
	if (gen === null) return
	try {
		if (await recalculateScore(env, lyricsId, { marked: gen })) return
		await dropCacheForLyric(env, lyricsId)
	} catch (err) {
		log.error("vote recalculation failed", { lyricsId, error: String(err) })
		// Nothing proved the vote a no-op, so refresh as if it moved the score.
		await refreshCacheForLyric(env, lyricsId).catch((refreshErr) =>
			log.error("vote cache refresh failed", { lyricsId, error: String(refreshErr) })
		)
	}
}
