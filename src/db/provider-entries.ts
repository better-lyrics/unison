import { NOW_EPOCH } from "@/db/predicates"
import { dropServedCopies, markVideosDirty } from "@/db/serve-cache"
import { spendVoteBudgetOn } from "@/db/vote-budget"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import {
	MARK_SCORE_STALE,
	recalculateProviderEntry,
	syncProviderReportHides,
} from "@/jobs/score-updater"
import type { Env } from "@/types"
import type { ProviderReportReason, SourceKey } from "@/utils/provider-ranking"
import type { SyncKind } from "@/utils/sync-type"

const log = new Logger("db")

/** What the client saw: one provider serving the lyrics behind `fingerprint` for `videoId`. */
export interface ProviderEntryRef {
	videoId: string
	fingerprint: string
	provider: SourceKey
	syncType: SyncKind
	lineCount: number
}

export interface ProviderVoteResult {
	success: boolean
	message: string
	countsAt: number | null
}

/**
 * Finds or creates the entry. A new entry lists no provider: a provider joins `providers[]` only
 * through a vote that counts (see countedProviders in the score updater), so neither a report, a
 * held vote nor a repeated one can lift the entry's prior. The sync type and line count are the first
 * writer's.
 */
async function upsertEntry(env: Env, ref: ProviderEntryRef): Promise<number> {
	const row = await env.DB.prepare(
		`INSERT INTO provider_entries (video_id, fingerprint, providers, sync_type, line_count)
		VALUES (?, ?, '{}'::text[], ?, ?)
		ON CONFLICT (video_id, fingerprint) DO NOTHING
		RETURNING id`
	)
		.bind(ref.videoId, ref.fingerprint, ref.syncType, ref.lineCount)
		.first<{ id: number }>()
	if (row) return Number(row.id)
	const existing = await findEntryId(env, ref.videoId, ref.fingerprint)
	if (existing === null) throw new Error("provider entry vanished during upsert")
	return existing
}

async function findEntryId(env: Env, videoId: string, fingerprint: string): Promise<number | null> {
	const row = await env.DB.prepare(
		"SELECT id FROM provider_entries WHERE video_id = ? AND fingerprint = ?"
	)
		.bind(videoId, fingerprint)
		.first<{ id: number }>()
	return row ? Number(row.id) : null
}

export function castProviderVote(
	env: Env,
	ref: ProviderEntryRef,
	userId: number,
	vote: 1 | -1
): Promise<ProviderVoteResult> {
	return castAttempt(env, ref, userId, vote, true)
}

async function castAttempt(
	env: Env,
	ref: ProviderEntryRef,
	userId: number,
	vote: 1 | -1,
	retryOnConflict: boolean
): Promise<ProviderVoteResult> {
	const entryId = await upsertEntry(env, ref)
	const existing = await env.DB.prepare(
		"SELECT vote FROM provider_votes WHERE entry_id = ? AND user_id = ?"
	)
		.bind(entryId, userId)
		.first<{ vote: number }>()
	if (existing && existing.vote === vote) {
		return { success: false, message: "Already voted", countsAt: null }
	}

	const write = existing
		? `UPDATE provider_votes SET vote = ?, provider = ?, created_at = ${NOW_EPOCH}
			WHERE entry_id = ? AND user_id = ? RETURNING 1 AS written`
		: `INSERT INTO provider_votes (vote, provider, entry_id, user_id) VALUES (?, ?, ?, ?)
			ON CONFLICT (entry_id, user_id) DO NOTHING RETURNING 1 AS written`
	const { written, gen, countsAt } = await writeProviderVote(env, entryId, async (tx) => {
		const row = await tx.prepare(write).bind(vote, ref.provider, entryId, userId).first()
		if (!row) return false
		const release = await spendVoteBudgetOn(tx, userId, { kind: "provider", id: entryId }, vote)
		const held = await tx
			.prepare(
				`UPDATE provider_votes SET counts_at = GREATEST(counts_at, ?::int)
				WHERE entry_id = ? AND user_id = ?
				RETURNING CASE WHEN counts_at > ${NOW_EPOCH} THEN counts_at END AS held_until`
			)
			.bind(release, entryId, userId)
			.first<{ held_until: number | null }>()
		return held?.held_until == null ? null : Number(held.held_until)
	})
	if (!written) {
		if (retryOnConflict) return castAttempt(env, ref, userId, vote, false)
		return { success: false, message: "Already voted", countsAt: null }
	}

	await recalculateAfterVote(env, entryId, ref.videoId, gen)
	log.info(existing ? "provider vote changed" : "provider vote cast", {
		entryId,
		videoId: ref.videoId,
		provider: ref.provider,
		userId,
		vote,
		countsAt,
	})
	return { success: true, message: existing ? "Vote updated" : "Vote recorded", countsAt }
}

export async function removeProviderVote(
	env: Env,
	videoId: string,
	fingerprint: string,
	userId: number
): Promise<{ success: boolean; message: string }> {
	const entryId = await findEntryId(env, videoId, fingerprint)
	if (entryId === null) return { success: false, message: "No vote to remove" }

	const { written, gen } = await writeProviderVote(env, entryId, async (tx) => {
		const row = await tx
			.prepare(
				"DELETE FROM provider_votes WHERE entry_id = ? AND user_id = ? RETURNING 1 AS written"
			)
			.bind(entryId, userId)
			.first()
		return row ? null : false
	})
	if (!written) return { success: false, message: "No vote to remove" }

	await recalculateAfterVote(env, entryId, videoId, gen)
	log.info("provider vote removed", { entryId, videoId, userId })
	return { success: true, message: "Vote removed" }
}

async function writeProviderVote(
	env: Env,
	entryId: number,
	voteWrite: (tx: D1Compat) => Promise<number | null | false>
): Promise<{ written: boolean; gen: string | null; countsAt: number | null }> {
	return env.DB.transaction(async (tx) => {
		const countsAt = await voteWrite(tx)
		if (countsAt === false) return { written: false, gen: null, countsAt: null }
		const row = await tx
			.prepare(
				`UPDATE provider_entries SET ${MARK_SCORE_STALE} WHERE id = ? RETURNING score_gen::text AS gen`
			)
			.bind(entryId)
			.first<{ gen: string }>()
		return { written: true, gen: row?.gen ?? null, countsAt }
	})
}

// The recalculation pushes the video to the Worker only when the entry's served state moved, so a
// held vote never reaches it. Unison's own ranking copy is dropped either way: it is cheap, and it
// heals a copy a missed refresh left behind.
async function recalculateAfterVote(
	env: Env,
	entryId: number,
	videoId: string,
	gen: string | null
): Promise<void> {
	if (gen === null) return
	try {
		if (await recalculateProviderEntry(env, entryId, { marked: gen })) return
		await dropServedCopies(env, [videoId], { primary: false })
	} catch (err) {
		log.error("provider vote recalculation failed", { entryId, error: String(err) })
		// Nothing proved the vote a no-op, so refresh as if it moved the ranking.
		await markVideosDirty(env, [videoId], { primary: false }).catch((refreshErr) =>
			log.error("provider vote refresh failed", { entryId, error: String(refreshErr) })
		)
	}
}

export async function submitProviderReport(
	env: Env,
	ref: ProviderEntryRef,
	userId: number,
	report: { reason: ProviderReportReason; details?: string }
): Promise<{ success: boolean; message: string }> {
	const entryId = await upsertEntry(env, ref)
	const inserted = await env.DB.prepare(
		`INSERT INTO provider_reports (entry_id, user_id, provider, reason, details)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (entry_id, user_id) DO NOTHING RETURNING id`
	)
		.bind(entryId, userId, ref.provider, report.reason, report.details ?? null)
		.first<{ id: number }>()
	if (!inserted) return { success: false, message: "Already reported" }

	try {
		if ((await syncProviderReportHides(env, entryId)) > 0) {
			log.warn("provider entry report-hidden", { entryId, videoId: ref.videoId })
		}
	} catch (err) {
		log.error("provider report hide failed", { entryId, error: String(err) })
	}
	log.info("provider report submitted", { entryId, userId, reason: report.reason })
	return { success: true, message: "Report submitted" }
}
