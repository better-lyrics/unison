import { NOW_EPOCH, bannedUserPredicate } from "@/db/predicates"
import type { D1Compat } from "@/infra/database"
import type { Confidence } from "@/types"

const level = (confidence: string) =>
	`array_position(ARRAY['low', 'medium', 'high'], ${confidence})`

export async function recordBanSettlements(
	db: D1Compat,
	userIds: number[],
	opts: { banned: boolean; uncoveredOnly?: boolean }
): Promise<number[]> {
	const res = await db
		.prepare(
			`INSERT INTO ban_settlements AS s (lyrics_id, confidence_before, banned_vote_since)
			SELECT l.id, COALESCE(l.confidence, 'low'),
				CASE WHEN ?::boolean THEN MIN(v.created_at) FILTER (WHERE v.vote = 1) END
			FROM lyrics l
			JOIN votes v ON v.lyrics_id = l.id AND v.user_id = ANY(?::int[])
			WHERE l.deleted_at IS NULL
			GROUP BY l.id, l.confidence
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
				banned_vote_since = CASE
					WHEN s.settled_at IS NOT NULL THEN EXCLUDED.banned_vote_since
					ELSE LEAST(s.banned_vote_since, EXCLUDED.banned_vote_since)
				END,
				settled_at = NULL,
				revision = s.revision + 1
			${opts.uncoveredOnly ? "WHERE s.settled_at IS NOT NULL" : ""}
			RETURNING lyrics_id`
		)
		.bind(opts.banned, userIds)
		.all<{ lyrics_id: number }>()
	return res.results.map((r) => r.lyrics_id).sort((a, b) => a - b)
}

export interface PendingSettlement {
	lyrics_id: number
	confidence_before: Confidence
	banned_vote_since: number | null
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
			`SELECT s.lyrics_id, s.confidence_before, s.banned_vote_since, s.revision, l.submitter_id,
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
