import { config } from "@/config"
import { aiSong } from "@/db/ai-songs"
import { confirmedEarlyVotesSql } from "@/db/standing"
import { readByIds } from "@/infra/database"
import { Logger } from "@/infra/logger"
import type { Confidence, Env } from "@/types"

const log = new Logger("db")

export interface ContributionEvent {
	userId: number
	delta: number
	kind: string
	refType: string
	refId: number
}

/** Applied on read, so a label found late or corrected later moves the XP with it. */
export const creditedEventSql = () => `(delta <= 0
	OR created_at < ${config.aiSongs.creditFrom}
	OR NOT EXISTS (
		SELECT 1 FROM lyrics l
		WHERE ${aiSong("l.video_id")} AND l.id = CASE ref_type
			WHEN 'lyric' THEN ref_id
			WHEN 'fulfillment' THEN (SELECT f.lyrics_id FROM request_fulfillments f WHERE f.id = ref_id)
		END
	))`

export async function addEvent(env: Env, event: ContributionEvent): Promise<boolean> {
	const row = await env.DB.prepare(
		`INSERT INTO contribution_events (user_id, delta, kind, ref_type, ref_id)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT (user_id, kind, ref_type, ref_id) DO NOTHING
		 RETURNING id`
	)
		.bind(event.userId, event.delta, event.kind, event.refType, event.refId)
		.first<{ id: number }>()
	return row !== null
}

export async function awardConfidenceXp(
	env: Env,
	submitterId: number,
	lyricsId: number,
	confidence: Confidence
): Promise<void> {
	if (confidence === "medium" || confidence === "high") {
		await addEvent(env, {
			userId: submitterId,
			delta: config.gamification.xp.weights.reachedMedium,
			kind: "reached-medium",
			refType: "lyric",
			refId: lyricsId,
		})
	}
	if (confidence === "high") {
		await addEvent(env, {
			userId: submitterId,
			delta: config.gamification.xp.weights.reachedHigh,
			kind: "reached-high",
			refType: "lyric",
			refId: lyricsId,
		})
	}
}

export async function revokeConfidenceXp(
	env: Env,
	submitterId: number,
	lyricsIds: number[],
	scope: { from?: Confidence; since?: number } = {}
): Promise<number> {
	if (lyricsIds.length === 0) return 0
	const from = scope.from ?? null
	const since = scope.since ?? null
	const row = await env.DB.prepare(`
		WITH removed AS (
			DELETE FROM contribution_events e
			USING lyrics l
			WHERE l.id = e.ref_id
				AND e.user_id = ?
				AND e.ref_type = 'lyric'
				AND e.ref_id = ANY(?::int[])
				AND (
					(e.kind IN ('reached-medium', 'first-for-song') AND l.confidence = 'low'
						AND (?::text IS NULL OR ?::text <> 'low' OR e.created_at >= ?::int))
					OR (e.kind = 'reached-high' AND l.confidence <> 'high'
						AND (?::text IS NULL OR ?::text = 'high' OR e.created_at >= ?::int))
				)
			RETURNING e.delta
		)
		SELECT COALESCE(SUM(delta), 0)::int AS xp FROM removed
	`)
		.bind(submitterId, lyricsIds, from, from, since, from, from, since)
		.first<{ xp: number }>()
	return row?.xp ?? 0
}

export async function revokeConfidenceXpForLyrics(
	env: Env,
	lyrics: { lyricsId: number; submitterId: number | null }[]
): Promise<number> {
	const bySubmitter = new Map<number, number[]>()
	for (const { lyricsId, submitterId } of lyrics) {
		if (submitterId === null) continue
		bySubmitter.set(submitterId, [...(bySubmitter.get(submitterId) ?? []), lyricsId])
	}
	let xp = 0
	for (const [submitterId, ids] of bySubmitter) {
		try {
			xp += await revokeConfidenceXp(env, submitterId, ids)
		} catch (err) {
			log.error("confidence xp revoke failed", { submitterId, error: String(err) })
		}
	}
	return xp
}

export async function awardRequestFilledXp(
	env: Env,
	fillerId: number,
	fulfillmentId: number
): Promise<boolean> {
	return addEvent(env, {
		userId: fillerId,
		delta: config.gamification.xp.weights.requestFilled,
		kind: "request-filled",
		refType: "fulfillment",
		refId: fulfillmentId,
	})
}

export async function awardFirstForSongXp(
	env: Env,
	submitterId: number,
	lyricsId: number,
	videoId: string,
	confidence: Confidence
): Promise<boolean> {
	if (confidence !== "medium" && confidence !== "high") return false
	const earliest = await env.DB.prepare(
		"SELECT MIN(id) AS min_id FROM lyrics WHERE video_id = ? AND deleted_at IS NULL"
	)
		.bind(videoId)
		.first<{ min_id: number | null }>()
	if (!earliest || Number(earliest.min_id) !== lyricsId) return false
	return addEvent(env, {
		userId: submitterId,
		delta: config.gamification.xp.weights.firstForSong,
		kind: "first-for-song",
		refType: "lyric",
		refId: lyricsId,
	})
}

export async function awardPenaltyXp(
	env: Env,
	submitterId: number,
	lyricsId: number
): Promise<boolean> {
	return addEvent(env, {
		userId: submitterId,
		delta: config.gamification.xp.weights.penalized,
		kind: "penalized",
		refType: "lyric",
		refId: lyricsId,
	})
}

export async function revokePenaltyXp(env: Env, lyricsIds: number[]): Promise<void> {
	if (lyricsIds.length === 0) return
	await env.DB.prepare(
		"DELETE FROM contribution_events WHERE kind = 'penalized' AND ref_type = 'lyric' AND ref_id = ANY(?::int[])"
	)
		.bind(lyricsIds)
		.run()
}

export async function awardStrikePenaltyXp(
	env: Env,
	submitterId: number,
	strikeId: number
): Promise<boolean> {
	return addEvent(env, {
		userId: submitterId,
		delta: config.voteIntegrity.repeatPenalty.xp,
		kind: "vote-manipulation",
		refType: "strike",
		refId: strikeId,
	})
}

export async function revokeStrikePenaltyXp(env: Env, strikeId: number): Promise<void> {
	await env.DB.prepare(
		"DELETE FROM contribution_events WHERE kind = 'vote-manipulation' AND ref_type = 'strike' AND ref_id = ?"
	)
		.bind(strikeId)
		.run()
}

export async function awardConsensusVotes(env: Env): Promise<void> {
	await env.DB.prepare(`INSERT INTO contribution_events (user_id, delta, kind, ref_type, ref_id)
		SELECT e.user_id, ?, 'consensus-vote', 'lyric', e.lyrics_id
		FROM (${confirmedEarlyVotesSql()}) e
		WHERE e.vote = e.verdict
		ON CONFLICT (user_id, kind, ref_type, ref_id) DO NOTHING`)
		.bind(config.gamification.xp.weights.consensusVote)
		.run()
}

export async function getXp(env: Env, userId: number): Promise<number> {
	const row = await env.DB.prepare(
		`SELECT COALESCE(SUM(delta), 0) AS xp FROM contribution_events
		 WHERE user_id = ? AND ${creditedEventSql()}`
	)
		.bind(userId)
		.first<{ xp: string | number }>()
	return Number(row?.xp ?? 0)
}

const xpByUserSql = (ids: string) => `SELECT user_id, COALESCE(SUM(delta), 0) AS xp
	FROM contribution_events
	WHERE user_id IN (${ids}) AND ${creditedEventSql()}
	GROUP BY user_id`

export async function getXpForUsers(env: Env, userIds: number[]): Promise<Map<number, number>> {
	const xp = new Map<number, number>()
	if (userIds.length === 0) return xp
	const res = await env.DB.prepare(readByIds(userIds, xpByUserSql))
		.bind(...userIds)
		.all<{ user_id: number; xp: string | number }>()
	for (const row of res.results) {
		xp.set(Number(row.user_id), Number(row.xp))
	}
	return xp
}
