import { NOW_EPOCH } from "@/db/predicates"
import { type D1Compat, advisoryXactLock } from "@/infra/database"

export type CaseSource = "reports" | "votes"

type ClosedCaseStatus = "removed" | "kept" | "lapsed" | "hidden"

export type CaseStatus = "open" | ClosedCaseStatus

export function lockLyricCases(tx: D1Compat, lyricsId: number): Promise<void> {
	return advisoryXactLock(tx, `flag:${lyricsId}`)
}

export async function insertOpenCase(
	db: D1Compat,
	lyricsId: number,
	source: CaseSource = "reports"
): Promise<number | null> {
	const opened = await db
		.prepare(
			`INSERT INTO report_cases (lyrics_id, source)
				SELECT ?, ? WHERE NOT EXISTS (
					SELECT 1 FROM report_cases WHERE lyrics_id = ? AND source = ? AND status = 'open'
				)
				ON CONFLICT (lyrics_id, source) WHERE status = 'open' DO NOTHING
				RETURNING id`
		)
		.bind(lyricsId, source, lyricsId, source)
		.first<{ id: number }>()
	return opened ? Number(opened.id) : null
}

export async function closeCase(
	db: D1Compat,
	caseId: number,
	status: ClosedCaseStatus
): Promise<void> {
	await db
		.prepare(`UPDATE report_cases SET status = ?, decided_at = ${NOW_EPOCH} WHERE id = ?`)
		.bind(status, caseId)
		.run()
}

export async function closeOpenCasesForDeletedLyric(
	db: D1Compat,
	lyricsId: number
): Promise<CaseSource[]> {
	const closed = await db
		.prepare(
			`UPDATE report_cases
				SET status = CASE source WHEN 'reports' THEN 'removed' ELSE 'lapsed' END,
					decided_at = ${NOW_EPOCH}
				WHERE lyrics_id = ? AND status = 'open'
				RETURNING source`
		)
		.bind(lyricsId)
		.all<{ source: CaseSource }>()
	return closed.results.map((r) => r.source)
}

export async function closeOpenCasesForLyrics(
	db: D1Compat,
	lyricsIds: number[],
	source: CaseSource,
	status: ClosedCaseStatus
): Promise<number[]> {
	if (lyricsIds.length === 0) return []
	const closed = await db
		.prepare(
			`UPDATE report_cases SET status = ?, decided_at = ${NOW_EPOCH}
				WHERE lyrics_id = ANY(?::int[]) AND source = ? AND status = 'open'
				RETURNING lyrics_id`
		)
		.bind(status, lyricsIds, source)
		.all<{ lyrics_id: number }>()
	return closed.results.map((r) => Number(r.lyrics_id))
}

export async function closeOpenCaseForLyric(
	db: D1Compat,
	lyricsId: number,
	source: CaseSource,
	status: ClosedCaseStatus
): Promise<boolean> {
	const closed = await db
		.prepare(
			`UPDATE report_cases SET status = ?, decided_at = ${NOW_EPOCH}
				WHERE lyrics_id = ? AND source = ? AND status = 'open'
				RETURNING id`
		)
		.bind(status, lyricsId, source)
		.first<{ id: number }>()
	return closed !== null
}
