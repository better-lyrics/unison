import { NOW_EPOCH, bannedUserPredicate } from "@/db/predicates"
import type { D1Compat } from "@/infra/database"
import type { Confidence } from "@/types"

const level = (confidence: string) =>
	`array_position(ARRAY['low', 'medium', 'high'], ${confidence})`

export async function recordBanSettlements(
	db: D1Compat,
	userIds: number[],
	opts: { uncoveredOnly?: boolean } = {}
): Promise<number[]> {
	const res = await db
		.prepare(
			`INSERT INTO ban_settlements AS s (lyrics_id, confidence_before, xp_event_floor)
			SELECT l.id, COALESCE(l.confidence, 'low'),
				(SELECT COALESCE(MAX(id), 0) FROM contribution_events)
			FROM lyrics l
			WHERE l.deleted_at IS NULL
				AND l.id IN (SELECT lyrics_id FROM votes WHERE user_id = ANY(?::int[]))
			ORDER BY l.id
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
			${opts.uncoveredOnly ? "WHERE s.settled_at IS NOT NULL" : ""}
			RETURNING lyrics_id`
		)
		.bind(userIds)
		.all<{ lyrics_id: number }>()
	return res.results.map((r) => r.lyrics_id).sort((a, b) => a - b)
}

export interface PendingSettlement {
	lyrics_id: number
	confidence_before: Confidence
	xp_event_floor: number
	revision: number
	submitter_id: number | null
	submitter_banned: boolean
}

export async function pendingSettlements(
	db: D1Compat,
	lyricsIds?: number[]
): Promise<PendingSettlement[]> {
	const scoped = lyricsIds !== undefined
	const res = await db
		.prepare(
			`SELECT s.lyrics_id, s.confidence_before, s.xp_event_floor, s.revision, l.submitter_id,
				${bannedUserPredicate("l.submitter_id")} AS submitter_banned
			FROM ban_settlements s
			JOIN lyrics l ON l.id = s.lyrics_id
			WHERE s.settled_at IS NULL ${scoped ? "AND s.lyrics_id = ANY(?::int[])" : ""}
			ORDER BY s.lyrics_id`
		)
		.bind(...(scoped ? [lyricsIds] : []))
		.all<PendingSettlement>()
	return res.results
}

export async function markSettled(db: D1Compat, settlement: PendingSettlement): Promise<void> {
	await db
		.prepare(
			`UPDATE ban_settlements SET settled_at = ${NOW_EPOCH}
			WHERE lyrics_id = ? AND revision = ? AND settled_at IS NULL`
		)
		.bind(settlement.lyrics_id, settlement.revision)
		.run()
}
