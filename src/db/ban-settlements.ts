import { revokeConfidenceXp } from "@/db/contribution-events"
import { NOW_EPOCH, bannedUserPredicate } from "@/db/predicates"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import { recalculateScore } from "@/jobs/score-updater"
import type { Confidence, Env } from "@/types"

const log = new Logger("db")

const level = (confidence: string) =>
	`array_position(ARRAY['low', 'medium', 'high'], ${confidence})`

export async function recordBanSettlements(tx: D1Compat, userIds: number[]): Promise<number[]> {
	const res = await tx
		.prepare(
			`WITH voted AS (
				SELECT id FROM lyrics
				WHERE deleted_at IS NULL
					AND id IN (SELECT lyrics_id FROM votes WHERE user_id = ANY(?::int[]))
				ORDER BY id
				FOR NO KEY UPDATE
			),
			bumped AS (
				UPDATE lyrics l SET score_gen = l.score_gen + 1
				FROM voted WHERE l.id = voted.id
				RETURNING l.id, COALESCE(l.confidence, 'low') AS confidence
			)
			INSERT INTO ban_settlements AS s (lyrics_id, confidence_before, xp_event_floor)
			SELECT id, confidence, (SELECT COALESCE(MAX(id), 0) FROM contribution_events)
			FROM bumped ORDER BY id
			ON CONFLICT (lyrics_id) DO UPDATE SET
				confidence_before = CASE
					WHEN s.settled_at IS NOT NULL
						OR ${level("EXCLUDED.confidence_before")} > ${level("s.confidence_before")}
					THEN EXCLUDED.confidence_before
					ELSE s.confidence_before
				END,
				created_at = CASE
					WHEN s.settled_at IS NOT NULL THEN EXCLUDED.created_at
					ELSE LEAST(s.created_at, EXCLUDED.created_at)
				END,
				xp_event_floor = CASE
					WHEN s.settled_at IS NOT NULL THEN EXCLUDED.xp_event_floor
					ELSE LEAST(s.xp_event_floor, EXCLUDED.xp_event_floor)
				END,
				settled_at = NULL,
				revision = s.revision + 1
			RETURNING lyrics_id`
		)
		.bind(userIds)
		.all<{ lyrics_id: number }>()
	return res.results.map((r) => r.lyrics_id).sort((a, b) => a - b)
}

interface Settlement {
	lyrics_id: number
	confidence_before: Confidence
	xp_event_floor: number
	revision: number
	submitter_id: number | null
	submitter_banned: boolean
}

export async function settleBans(env: Env, lyricsIds?: number[]): Promise<number> {
	const scoped = lyricsIds !== undefined
	const pending = await env.DB.prepare(
		`SELECT s.lyrics_id, s.confidence_before, s.xp_event_floor, s.revision, l.submitter_id,
			${bannedUserPredicate("l.submitter_id")} AS submitter_banned
		FROM ban_settlements s
		JOIN lyrics l ON l.id = s.lyrics_id
		WHERE s.settled_at IS NULL ${scoped ? "AND s.lyrics_id = ANY(?::int[])" : ""}
		ORDER BY s.lyrics_id`
	)
		.bind(...(scoped ? [lyricsIds] : []))
		.all<Settlement>()

	let settled = 0
	for (const settlement of pending.results) {
		try {
			await settle(env, settlement)
			settled++
		} catch (err) {
			log.error("ban settlement failed", { lyricsId: settlement.lyrics_id, error: String(err) })
		}
	}
	return settled
}

async function settle(env: Env, settlement: Settlement): Promise<void> {
	await recalculateScore(env, settlement.lyrics_id, { waitForLock: true })
	if (settlement.submitter_id !== null && !settlement.submitter_banned) {
		await revokeConfidenceXp(env, settlement.submitter_id, [settlement.lyrics_id], {
			from: settlement.confidence_before,
			afterEventId: settlement.xp_event_floor,
		})
	}
	await env.DB.prepare(
		`UPDATE ban_settlements SET settled_at = ${NOW_EPOCH}
		WHERE lyrics_id = ? AND revision = ? AND settled_at IS NULL`
	)
		.bind(settlement.lyrics_id, settlement.revision)
		.run()
}
