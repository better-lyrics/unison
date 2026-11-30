import { config } from "@/config"
import { NOW_EPOCH } from "@/db/predicates"
import { type D1Compat, advisoryXactLockIds } from "@/infra/database"
import type { Env } from "@/types"

const VOTE_BUDGET_LOCK_NAMESPACE = 5302

const { down, freshKeyHoldSec, windowSec } = config.voteBudget

export interface VoteRelease {
	countsAt: number | null
	held: boolean
}

// Call inside the vote's transaction: the per-voter lock keeps concurrent votes from one key in budget.
export async function spendVoteBudget(
	tx: D1Compat,
	userId: number,
	lyricsId: number,
	vote: 1 | -1
): Promise<VoteRelease> {
	await advisoryXactLockIds(tx, VOTE_BUDGET_LOCK_NAMESPACE, userId)

	const voter = await tx
		.prepare(
			`SELECT ${NOW_EPOCH} AS now, u.created_at,
				EXISTS (SELECT 1 FROM committee_members c WHERE c.user_id = u.id) AS exempt,
				b.user_id IS NOT NULL AS spent, b.counts_at AS spent_counts_at
			FROM users u
			LEFT JOIN vote_budget_ledger b ON b.user_id = u.id AND b.lyrics_id = ? AND b.direction = ?
			WHERE u.id = ?`
		)
		.bind(lyricsId, vote, userId)
		.first<{
			now: number
			created_at: number
			exempt: boolean
			spent: boolean
			spent_counts_at: number | null
		}>()
	if (!voter) return { countsAt: null, held: false }
	const now = Number(voter.now)
	if (voter.spent) {
		const countsAt = voter.spent_counts_at === null ? null : Number(voter.spent_counts_at)
		return { countsAt, held: countsAt !== null && countsAt > now }
	}

	const countsAt = voter.exempt ? null : await holdUntil(tx, userId, vote, now, voter.created_at)
	await tx
		.prepare(
			`INSERT INTO vote_budget_ledger (user_id, lyrics_id, direction, first_at, counts_at)
			VALUES (?, ?, ?, ?, ?)`
		)
		.bind(userId, lyricsId, vote, now, countsAt)
		.run()
	return { countsAt, held: countsAt !== null }
}

async function holdUntil(
	tx: D1Compat,
	userId: number,
	vote: 1 | -1,
	now: number,
	createdAt: number
): Promise<number | null> {
	const freshUntil = Number(createdAt) + freshKeyHoldSec
	const earliest = Math.max(now, freshUntil)
	if (vote === 1) return earliest > now ? earliest : null

	const slot = await tx
		.prepare(
			`SELECT COALESCE(counts_at, first_at) AS counted_at FROM vote_budget_ledger
			WHERE user_id = ? AND direction = -1
			ORDER BY counted_at DESC OFFSET ? LIMIT 1`
		)
		.bind(userId, down - 1)
		.first<{ counted_at: number }>()
	const countsAt = slot ? Math.max(earliest, Number(slot.counted_at) + windowSec + 1) : earliest
	return countsAt > now ? countsAt : null
}

export async function pruneVoteBudgetLedger(env: Env): Promise<number> {
	const pruned = await env.DB.prepare(
		`DELETE FROM vote_budget_ledger
		WHERE counts_at IS NULL AND first_at < ${NOW_EPOCH} - ?
		RETURNING 1`
	)
		.bind(windowSec)
		.all()
	return pruned.results.length
}
