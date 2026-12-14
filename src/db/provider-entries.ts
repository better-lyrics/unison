import { config } from "@/config"
import { COUNTED_VOTER_PREDICATE, NOW_EPOCH, hasStanding, ownsLiveLyricFor } from "@/db/predicates"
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
	code?: "ALREADY_VOTED"
	message: string
	countsAt: number | null
}

/** Why a vote or report could not create the entry it names. */
class EntryRefused extends Error {}

const HELD_ON_NEW_ENTRY = "Vote held: a held vote cannot add a new entry"
const ENTRY_CAP_REACHED = "Too many new entries: try again later"

/**
 * The entry for what the client saw. blf1 fingerprints hash the sync type, so an entry is keyed by
 * video, fingerprint and sync type: a claim under the wrong sync type is a separate entry that cannot
 * change the honest one.
 */
async function findEntryId(db: D1Compat, ref: ProviderEntryRef): Promise<number | null> {
	const row = await db
		.prepare(
			"SELECT id FROM provider_entries WHERE video_id = ? AND fingerprint = ? AND sync_type = ?"
		)
		.bind(ref.videoId, ref.fingerprint, ref.syncType)
		.first<{ id: number }>()
	return row ? Number(row.id) : null
}

/**
 * Creates the entry, within the caps on entries per video and new entries per key per day, or finds
 * the one a concurrent writer created. A new entry lists no provider: a provider joins `providers[]`
 * only through counted votes (see countedProviders in the score updater). The line count is the
 * creator's. Resolves to the id and whether this call created it; throws EntryRefused at a cap.
 */
async function createEntry(
	tx: D1Compat,
	ref: ProviderEntryRef,
	userId: number
): Promise<{ id: number; created: boolean }> {
	const { perVideo, perKeyPerDay } = config.providerRanking.entryCaps
	const room = await tx
		.prepare(
			`SELECT
				(SELECT COUNT(*) FROM provider_entries WHERE video_id = ?) < ? AS video_room,
				(SELECT COUNT(*) FROM provider_entries
					WHERE created_by = ? AND first_seen_at > ${NOW_EPOCH} - 86400) < ? AS key_room`
		)
		.bind(ref.videoId, perVideo, userId, perKeyPerDay)
		.first<{ video_room: boolean; key_room: boolean }>()
	if (!room?.video_room || !room.key_room) {
		const existing = await findEntryId(tx, ref)
		if (existing !== null) return { id: existing, created: false }
		throw new EntryRefused(ENTRY_CAP_REACHED)
	}
	const row = await tx
		.prepare(
			`INSERT INTO provider_entries (video_id, fingerprint, providers, sync_type, line_count, created_by)
			VALUES (?, ?, '{}'::text[], ?, ?, ?)
			ON CONFLICT (video_id, fingerprint, sync_type) DO NOTHING
			RETURNING id`
		)
		.bind(ref.videoId, ref.fingerprint, ref.syncType, ref.lineCount, userId)
		.first<{ id: number }>()
	if (row) return { id: Number(row.id), created: true }
	const existing = await findEntryId(tx, ref)
	if (existing === null) throw new Error("provider entry vanished during upsert")
	return { id: existing, created: false }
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
	const found = await findEntryId(env.DB, ref)
	const existing =
		found === null
			? null
			: await env.DB.prepare("SELECT vote FROM provider_votes WHERE entry_id = ? AND user_id = ?")
					.bind(found, userId)
					.first<{ vote: number }>()
	if (existing && existing.vote === vote) {
		return { success: false, code: "ALREADY_VOTED", message: "Already voted", countsAt: null }
	}

	const write = existing
		? `UPDATE provider_votes SET vote = ?, provider = ?, created_at = ${NOW_EPOCH}
			WHERE entry_id = ? AND user_id = ? RETURNING 1 AS written`
		: `INSERT INTO provider_votes (vote, provider, entry_id, user_id) VALUES (?, ?, ?, ?)
			ON CONFLICT (entry_id, user_id) DO NOTHING RETURNING 1 AS written`
	let outcome: { written: boolean; entryId: number; gen: string | null; countsAt: number | null }
	try {
		outcome = await env.DB.transaction(async (tx) => {
			const entry =
				found === null ? await createEntry(tx, ref, userId) : { id: found, created: false }
			const row = await tx.prepare(write).bind(vote, ref.provider, entry.id, userId).first()
			if (!row) return { written: false, entryId: entry.id, gen: null, countsAt: null }
			const release = await spendVoteBudgetOn(tx, userId, { kind: "provider", id: entry.id }, vote)
			const held = await tx
				.prepare(
					`UPDATE provider_votes SET counts_at = GREATEST(counts_at, ?::int)
					WHERE entry_id = ? AND user_id = ?
					RETURNING CASE WHEN counts_at > ${NOW_EPOCH} THEN counts_at END AS held_until`
				)
				.bind(release, entry.id, userId)
				.first<{ held_until: number | null }>()
			const countsAt = held?.held_until == null ? null : Number(held.held_until)
			// Rolls back the entry, the vote and the budget spend together.
			if (entry.created && countsAt !== null) throw new EntryRefused(HELD_ON_NEW_ENTRY)
			const gen = await markEntryStale(tx, entry.id)
			return { written: true, entryId: entry.id, gen, countsAt }
		})
	} catch (err) {
		if (err instanceof EntryRefused) return { success: false, message: err.message, countsAt: null }
		throw err
	}
	if (!outcome.written) {
		if (retryOnConflict) return castAttempt(env, ref, userId, vote, false)
		return { success: false, message: "Already voted", countsAt: null }
	}

	const { entryId, gen, countsAt } = outcome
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

async function markEntryStale(tx: D1Compat, entryId: number): Promise<string | null> {
	const row = await tx
		.prepare(
			`UPDATE provider_entries SET ${MARK_SCORE_STALE} WHERE id = ? RETURNING score_gen::text AS gen`
		)
		.bind(entryId)
		.first<{ gen: string }>()
	return row?.gen ?? null
}

/**
 * Removes the caller's vote on a fingerprint. The client names no sync type here, so this covers every
 * entry for the fingerprint the caller voted on; normally there is one.
 */
export async function removeProviderVote(
	env: Env,
	videoId: string,
	fingerprint: string,
	userId: number
): Promise<{ success: boolean; message: string }> {
	const voted = await env.DB.prepare(
		`SELECT e.id FROM provider_entries e
		JOIN provider_votes v ON v.entry_id = e.id AND v.user_id = ?
		WHERE e.video_id = ? AND e.fingerprint = ?
		ORDER BY e.id`
	)
		.bind(userId, videoId, fingerprint)
		.all<{ id: number }>()

	let removed = 0
	for (const { id } of voted.results) {
		const entryId = Number(id)
		const gen = await env.DB.transaction(async (tx) => {
			const row = await tx
				.prepare(
					"DELETE FROM provider_votes WHERE entry_id = ? AND user_id = ? RETURNING 1 AS written"
				)
				.bind(entryId, userId)
				.first()
			return row ? await markEntryStale(tx, entryId) : false
		})
		if (gen === false) continue
		removed++
		await recalculateAfterVote(env, entryId, videoId, gen)
		log.info("provider vote removed", { entryId, videoId, userId })
	}
	if (removed === 0) return { success: false, message: "No vote to remove" }
	return { success: true, message: "Vote removed" }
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

/**
 * Whether a report from this key would count towards a hide now (see syncProviderReportHides). One that
 * cannot is not worth a new entry, so it is acknowledged without being stored.
 */
async function reportCanCount(
	env: Env,
	ref: ProviderEntryRef,
	userId: number,
	reason: ProviderReportReason
): Promise<boolean> {
	if (!(config.providerRanking.reportHide.reasons as readonly string[]).includes(reason)) {
		return false
	}
	const row = await env.DB.prepare(
		`SELECT ${hasStanding("u")} AND ${COUNTED_VOTER_PREDICATE}
			AND NOT ${ownsLiveLyricFor("u.id", "target.video_id")} AS counts
		FROM users u, (SELECT ?::text AS video_id) target
		WHERE u.id = ?`
	)
		.bind(ref.videoId, userId)
		.first<{ counts: boolean }>()
	return row?.counts === true
}

export async function submitProviderReport(
	env: Env,
	ref: ProviderEntryRef,
	userId: number,
	report: { reason: ProviderReportReason; details?: string }
): Promise<{ success: boolean; message: string }> {
	const found = await findEntryId(env.DB, ref)
	if (found === null && !(await reportCanCount(env, ref, userId, report.reason))) {
		log.info("provider report not stored", { videoId: ref.videoId, userId, reason: report.reason })
		return { success: true, message: "Report submitted" }
	}

	let inserted: { entryId: number; id: number } | null
	try {
		inserted = await env.DB.transaction(async (tx) => {
			const entry =
				found === null ? await createEntry(tx, ref, userId) : { id: found, created: false }
			const row = await tx
				.prepare(
					`INSERT INTO provider_reports (entry_id, user_id, provider, reason, details)
					VALUES (?, ?, ?, ?, ?)
					ON CONFLICT (entry_id, user_id) DO NOTHING RETURNING id`
				)
				.bind(entry.id, userId, ref.provider, report.reason, report.details ?? null)
				.first<{ id: number }>()
			return row ? { entryId: entry.id, id: Number(row.id) } : null
		})
	} catch (err) {
		if (err instanceof EntryRefused) return { success: false, message: err.message }
		throw err
	}
	if (!inserted) return { success: false, message: "Already reported" }
	const { entryId } = inserted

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
