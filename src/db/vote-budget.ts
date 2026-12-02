import { config } from "@/config"
import { NOW_EPOCH, freshKeyEndsAt, voteBudgetExempt } from "@/db/predicates"
import { type D1Compat, LOCK_NAMESPACE, advisoryXactLockIds } from "@/infra/database"
import type { Env } from "@/types"

const { down, windowSec } = config.voteBudget

/** What a vote is on: a Unison lyric, or a provider entry (a fingerprint another source served). */
export type VoteTarget = { kind: "lyric"; id: number } | { kind: "provider"; id: number }

const TARGET_COLUMN = { lyric: "lyrics_id", provider: "provider_entry_id" } as const

// Call inside the vote's transaction: the per-voter lock keeps concurrent votes from one key in budget.
export function spendVoteBudget(
	tx: D1Compat,
	userId: number,
	lyricsId: number,
	vote: 1 | -1
): Promise<number | null> {
	return spendVoteBudgetOn(tx, userId, { kind: "lyric", id: lyricsId }, vote)
}

// One daily downvote budget covers both kinds: the window below counts every downvote of the voter.
export async function spendVoteBudgetOn(
	tx: D1Compat,
	userId: number,
	target: VoteTarget,
	vote: 1 | -1
): Promise<number | null> {
	await advisoryXactLockIds(tx, LOCK_NAMESPACE.voteBudget, userId)
	const column = TARGET_COLUMN[target.kind]

	const voter = await tx
		.prepare(
			`SELECT ${NOW_EPOCH} AS now, ${freshKeyEndsAt("u")} AS fresh_until,
				${voteBudgetExempt("u")} AS exempt,
				b.user_id IS NOT NULL AS spent, b.counts_at AS spent_counts_at
			FROM users u
			LEFT JOIN vote_budget_ledger b ON b.user_id = u.id AND b.entry_kind = '${target.kind}'
				AND b.${column} = ? AND b.direction = ?
			WHERE u.id = ?`
		)
		.bind(target.id, vote, userId)
		.first<{
			now: number
			fresh_until: number
			exempt: boolean
			spent: boolean
			spent_counts_at: number | null
		}>()
	if (!voter) return null
	const now = Number(voter.now)
	if (voter.spent) return voter.spent_counts_at === null ? null : Number(voter.spent_counts_at)

	const countsAt = voter.exempt
		? null
		: await holdUntil(tx, userId, vote, now, Number(voter.fresh_until))
	await tx
		.prepare(
			`INSERT INTO vote_budget_ledger (user_id, entry_kind, ${column}, direction, first_at, counts_at)
			VALUES (?, ?, ?, ?, ?, ?)`
		)
		.bind(userId, target.kind, target.id, vote, now, countsAt)
		.run()
	return countsAt
}

async function holdUntil(
	tx: D1Compat,
	userId: number,
	vote: 1 | -1,
	now: number,
	freshUntil: number
): Promise<number | null> {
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
