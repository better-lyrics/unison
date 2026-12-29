import { config } from "@/config"
import { type AwardedBadge, evaluateAndAward } from "@/db/badges"
import { type PendingSettlement, markSettled, pendingSettlements } from "@/db/ban-settlements"
import {
	awardConfidenceXp,
	awardConsensusVotes,
	awardFirstForSongXp,
	awardPenaltyXp,
	revokeConfidenceXp,
	revokePenaltyXp,
} from "@/db/contribution-events"
import { lapseUnqualifiedCases } from "@/db/flags"
import { invalidateCacheForLyric } from "@/db/lyrics"
import {
	HIDE_PENALTY_PREDICATE,
	LOYAL_ONLY_EXPR_JOINED,
	NOW_EPOCH,
	VOTE_HIDE_COUNT_RULE,
	hasStanding,
	scoredVotePredicate,
	voteHideKeepRule,
} from "@/db/predicates"
import { updateReputations } from "@/db/reputation"
import { type StandingRefresh, refreshStanding } from "@/db/standing"
import { syncVoteCase, syncVoteCases } from "@/db/vote-cases"
import { LOCK_NAMESPACE, advisoryXactLockIds, tryAdvisoryXactLock } from "@/infra/database"
import { Logger } from "@/infra/logger"
import type { Confidence, Env } from "@/types"
import { notify } from "@/utils/ntfy"

const log = new Logger("cron")

interface VoteWithUser {
	vote: number
	reputation: number
	avg_vote: number
	is_self_vote: number
	standing?: boolean
}

interface LyricsScoreUpdate {
	id: number
	effective_score: number
	vote_count: number
	diversity_bonus: number
	confidence: Confidence
}

export const MARK_SCORE_STALE = "score_gen = score_gen + 1"

interface RecalcPass {
	update: LyricsScoreUpdate
	gen: string
	unhidden: boolean
}

export async function recalculateScore(
	env: Env,
	lyricsId: number,
	opts: { waitForLock?: boolean; marked?: string; invalidated?: Set<string> } = {}
): Promise<void> {
	if (opts.marked === undefined) {
		const marked = await env.DB.prepare(
			`UPDATE lyrics SET ${MARK_SCORE_STALE} WHERE id = ? AND deleted_at IS NULL RETURNING id`
		)
			.bind(lyricsId)
			.first<{ id: number }>()
		if (!marked) return
	}

	let last: RecalcPass | null = null
	for (let pass = 0; pass < config.recalc.maxPasses; pass++) {
		const result = await env.DB.transaction((tx) =>
			recalcPass({ ...env, DB: tx }, lyricsId, opts.waitForLock === true)
		)
		if (result === "locked" && pass === 0 && opts.marked !== undefined) {
			await waitForScoreGen(env, lyricsId, opts.marked)
		}
		if (result === "locked" || result === null) break
		last = result
		if (result.unhidden) env.LOOKUP_PURGE?.enqueue([lyricsId])
		const stale = await env.DB.prepare(
			"SELECT score_gen > ?::bigint AS stale FROM lyrics WHERE id = ? AND deleted_at IS NULL"
		)
			.bind(result.gen, lyricsId)
			.first<{ stale: boolean }>()
		if (!stale?.stale) break
	}
	if (!last) return

	// Outside the pass: the case lock is taken before the lyric row everywhere else.
	await syncVoteCase(env, lyricsId)
	await invalidateCacheForLyric(env, lyricsId, opts.invalidated)

	log.debug("recalculated score", { lyricsId, effective_score: last.update.effective_score })
}

async function waitForScoreGen(env: Env, lyricsId: number, gen: string): Promise<void> {
	const deadline = Date.now() + config.recalc.voteWaitMs
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, config.recalc.votePollMs))
		const row = await env.DB.prepare(
			"SELECT score_done_gen >= ?::bigint AS done FROM lyrics WHERE id = ?"
		)
			.bind(gen, lyricsId)
			.first<{ done: boolean }>()
		if (!row || row.done) return
	}
}

async function recalcPass(
	env: Env,
	lyricsId: number,
	waitForLock: boolean
): Promise<RecalcPass | "locked" | null> {
	if (waitForLock) await advisoryXactLockIds(env.DB, LOCK_NAMESPACE.recalc, lyricsId)
	else if (!(await tryAdvisoryXactLock(env.DB, LOCK_NAMESPACE.recalc, lyricsId))) return "locked"

	const row = await env.DB.prepare(
		`SELECT l.score_gen::text AS gen, l.video_id, l.submitter_id, ${LOYAL_ONLY_EXPR_JOINED} AS loyal_only
		FROM lyrics l WHERE l.id = ? AND l.deleted_at IS NULL`
	)
		.bind(lyricsId)
		.first<{ gen: string; video_id: string; submitter_id: number | null; loyal_only: boolean }>()
	if (!row) return null

	const votes = await env.DB.prepare(`
		SELECT v.vote, u.reputation, u.avg_vote, v.is_self_vote, ${hasStanding("u")} AS standing
		FROM votes v
		JOIN users u ON v.user_id = u.id
		WHERE v.lyrics_id = ? AND ${scoredVotePredicate()}
	`)
		.bind(lyricsId)
		.all<VoteWithUser>()

	const voteRows = votes.results || []
	const loyalOnly = row.loyal_only === true
	const update = calculateScore(lyricsId, voteRows, loyalOnly)
	const upvotes = voteRows.filter((v) => v.vote === 1).length
	const downvotes = voteRows.filter((v) => v.vote === -1).length
	const standing = voteRows.filter((v) => v.standing && !v.is_self_vote)
	const standingUp = standing.filter((v) => v.vote === 1).length
	const standingDown = standing.length - standingUp

	await env.DB.prepare(`
		UPDATE lyrics SET
			effective_score = ?,
			vote_count = ?,
			upvotes = ?,
			downvotes = ?,
			score = ?,
			diversity_bonus = ?,
			confidence = ?,
			loyal_only = ?,
			standing_up = ?,
			standing_down = ?,
			score_done_gen = ?::bigint,
			score_updated_at = EXTRACT(EPOCH FROM NOW())::INTEGER
		WHERE id = ?
	`)
		.bind(
			update.effective_score,
			update.vote_count,
			upvotes,
			downvotes,
			upvotes - downvotes,
			update.diversity_bonus,
			update.confidence,
			loyalOnly,
			standingUp,
			standingDown,
			row.gen,
			update.id
		)
		.run()
	const unhidden = (await syncVoteHiddenSince(env, lyricsId)).length > 0
	if (typeof row.submitter_id === "number") {
		await awardConfidenceXp(env, row.submitter_id, lyricsId, update.confidence)
		await awardFirstForSongXp(env, row.submitter_id, lyricsId, row.video_id, update.confidence)
	}

	return { update, gen: row.gen, unhidden }
}

export async function syncVoteHiddenSince(env: Env, lyricsId?: number): Promise<number[]> {
	const hidden = `COALESCE(CASE WHEN vote_hidden_since IS NULL
		THEN ${VOTE_HIDE_COUNT_RULE} AND standing_down >= ${config.moderation.autoHide.minStandingDownvotes}
		ELSE ${voteHideKeepRule()} END, FALSE)`
	const changed = `deleted_at IS NULL AND (vote_hidden_since IS NULL) = ${hidden}`
	const { results } = await env.DB.prepare(
		`UPDATE lyrics SET
			vote_hidden_since = CASE WHEN ${hidden} THEN CASE
				WHEN vote_unhidden_at >= ${NOW_EPOCH} - ${config.moderation.autoHide.rehideGraceSec}
				THEN COALESCE(vote_last_hidden_since, ${NOW_EPOCH})
				ELSE ${NOW_EPOCH}
			END END,
			vote_unhidden_at = CASE WHEN ${hidden} THEN vote_unhidden_at ELSE ${NOW_EPOCH} END,
			vote_last_hidden_since = CASE WHEN ${hidden} THEN vote_last_hidden_since ELSE vote_hidden_since END
		FROM (
			SELECT id FROM lyrics
			WHERE ${changed} ${lyricsId === undefined ? "" : "AND id = ?"}
			ORDER BY id
			FOR NO KEY UPDATE
		) target
		WHERE lyrics.id = target.id AND ${changed}
		RETURNING lyrics.id, vote_hidden_since IS NULL AS unhidden`
	)
		.bind(...(lyricsId === undefined ? [] : [lyricsId]))
		.all<{ id: number; unhidden: boolean }>()
	return results.filter((r) => r.unhidden).map((r) => r.id)
}

async function syncAllVoteHides(env: Env): Promise<void> {
	const unhidden = await syncVoteHiddenSince(env)
	env.LOOKUP_PURGE?.enqueue(unhidden)
}

export async function settleBans(
	env: Env,
	lyricsIds?: number[],
	invalidated?: Set<string>
): Promise<number> {
	let settled = 0
	for (const settlement of await pendingSettlements(env.DB, lyricsIds)) {
		try {
			await settleBan(env, settlement, invalidated)
			settled++
		} catch (err) {
			log.error("ban settlement failed", { lyricsId: settlement.lyrics_id, error: String(err) })
		}
	}
	return settled
}

async function settleBan(
	env: Env,
	settlement: PendingSettlement,
	invalidated?: Set<string>
): Promise<void> {
	await recalculateScore(env, settlement.lyrics_id, { waitForLock: true, invalidated })
	if (settlement.submitter_id !== null && !settlement.submitter_banned) {
		await revokeConfidenceXp(env, settlement.submitter_id, [settlement.lyrics_id], {
			from: settlement.confidence_before,
			since: settlement.banned_vote_since ?? undefined,
		})
	}
	await markSettled(env.DB, settlement)
}

export interface UserBadgeAward {
	userId: number
	badges: AwardedBadge[]
}

export async function updateScores(
	env: Env
): Promise<{ updated: number; awarded: UserBadgeAward[] }> {
	await syncUserVoteStats(env)

	await applyStanding(env)

	await updateReputations(env)

	await awardConsensusVotes(env).catch((err) =>
		log.error("consensus xp failed", { error: (err as Error).message })
	)

	await settleBans(env).catch((err) =>
		log.error("ban settlement failed", { error: (err as Error).message })
	)

	const staleLyrics = await env.DB.prepare(`
		SELECT id AS lyrics_id FROM lyrics
		WHERE score_updated_at IS NULL AND vote_count > 0 AND deleted_at IS NULL
		UNION
		SELECT DISTINCT v.lyrics_id FROM votes v
		JOIN lyrics l ON l.id = v.lyrics_id
		WHERE v.created_at > (EXTRACT(EPOCH FROM NOW())::INTEGER - 21600)
			AND l.deleted_at IS NULL
		UNION
		${DIRTY_LYRICS}
	`).all<{ lyrics_id: number }>()

	const staleIds = (staleLyrics.results || []).map((r) => r.lyrics_id)

	let updated = 0
	for (const lyrics_id of staleIds) {
		await recalculateScore(env, lyrics_id, { waitForLock: true })
		updated++
	}

	log.debug("safety-net recalculated stale scores", { count: updated })

	await syncAllVoteHides(env)

	const voteCases = await syncVoteCases(env)
	if (voteCases.opened + voteCases.lapsed > 0) log.info("synced vote cases", voteCases)

	await applyAutoHidePenalty(env)

	const awarded = await evaluateAffectedBadges(env, staleIds)

	return { updated, awarded }
}

async function syncUserVoteStats(env: Env): Promise<void> {
	await env.DB.prepare(`
		UPDATE users u SET avg_vote = s.avg_vote, vote_count = s.vote_count
		FROM (
			SELECT u.id, COALESCE(AVG(v.vote), 0)::double precision AS avg_vote,
				COUNT(v.vote)::int AS vote_count
			FROM users u
			LEFT JOIN votes v ON v.user_id = u.id
			GROUP BY u.id
		) s
		WHERE s.id = u.id
			AND (u.avg_vote IS DISTINCT FROM s.avg_vote OR u.vote_count IS DISTINCT FROM s.vote_count)
	`).run()
}

async function evaluateAffectedBadges(env: Env, staleIds: number[]): Promise<UserBadgeAward[]> {
	if (staleIds.length === 0) return []

	const placeholders = staleIds.map(() => "?").join(", ")
	const affected = await env.DB.prepare(
		`SELECT DISTINCT submitter_id AS user_id FROM lyrics
		 WHERE id IN (${placeholders}) AND submitter_id IS NOT NULL
		 UNION
		 SELECT DISTINCT user_id FROM votes WHERE lyrics_id IN (${placeholders})`
	)
		.bind(...staleIds, ...staleIds)
		.all<{ user_id: number }>()

	const awarded: UserBadgeAward[] = []
	for (const { user_id } of affected.results || []) {
		const badges = await evaluateAndAward(env, user_id).catch((err) => {
			log.error("badge eval failed", { userId: user_id, error: (err as Error).message })
			return [] as AwardedBadge[]
		})
		if (badges.length > 0) awarded.push({ userId: user_id, badges })
	}
	return awarded
}

export async function recomputeAllScores(env: Env): Promise<{ updated: number }> {
	const rows = await env.DB.prepare(
		`SELECT id AS lyrics_id FROM lyrics l
		WHERE l.deleted_at IS NULL
			AND (l.vote_count > 0 OR l.score_gen <> l.score_done_gen
				OR EXISTS (SELECT 1 FROM votes v WHERE v.lyrics_id = l.id))`
	).all<{ lyrics_id: number }>()

	let updated = 0
	for (const { lyrics_id } of rows.results || []) {
		await recalculateScore(env, lyrics_id, { waitForLock: true })
		updated++
	}

	log.info("full score recompute complete", { updated })
	return { updated }
}

const DIRTY_LYRICS =
	"SELECT id FROM lyrics WHERE score_gen <> score_done_gen AND deleted_at IS NULL"

const STANDING_ALERT_KEY = "standing:new-alert"

async function alertOnNewStanding(
	env: Env,
	{ added, deferred, left }: Pick<StandingRefresh, "added" | "deferred" | "left">
): Promise<void> {
	const { alertNewPerRun, maxNew, newWindowSec, alertQuietSec } = config.standing
	const spent = left === 0 && added + deferred > 0
	if (!spent && (added === 0 || added < Math.min(alertNewPerRun, maxNew))) return
	if ((await env.CACHE.get(STANDING_ALERT_KEY)) !== null) return
	const sent = await notify(
		`One standing refresh granted ${added} new keys, ${deferred} deferred, ${left} left of ${maxNew} per ${newWindowSec / 3600} hours.`,
		{ title: "Unison standing" }
	)
	if (sent) await env.CACHE.put(STANDING_ALERT_KEY, "1", { expirationTtl: alertQuietSec })
}

async function applyStanding(env: Env): Promise<void> {
	const refresh = await refreshStanding(env)
	const { flipped, passes, added, deferred, left } = refresh
	if (flipped.length > 0) {
		log.info("standing changed", { users: flipped.length, passes, added, deferred, left })
	}
	await alertOnNewStanding(env, refresh).catch((err) =>
		log.error("standing alert failed", { error: String(err) })
	)
	await lapseUnqualifiedCases(env).catch((err) =>
		log.error("report case lapse failed", { error: String(err) })
	)
}

export async function prepareStanding(env: Env): Promise<void> {
	await applyStanding(env)
	const dirty = await env.DB.prepare(`${DIRTY_LYRICS} ORDER BY id`).all<{ id: number }>()
	for (const { id } of dirty.results) await recalculateScore(env, Number(id))
	await syncAllVoteHides(env)
	await updateReputations(env)
}

async function applyAutoHidePenalty(env: Env): Promise<void> {
	const changed = await env.DB.transaction(async (tx) => {
		const due = await tx
			.prepare(
				`SELECT l.id, l.submitter_id FROM lyrics l
				WHERE l.submitter_id IS NOT NULL AND ${HIDE_PENALTY_PREDICATE}
					AND NOT EXISTS (SELECT 1 FROM contribution_events ce
						WHERE ce.kind = 'penalized' AND ce.ref_type = 'lyric' AND ce.ref_id = l.id)`
			)
			.all<{ id: number; submitter_id: number }>()
		const lifted = await tx
			.prepare(
				`SELECT l.id, l.submitter_id FROM contribution_events ce
				JOIN lyrics l ON l.id = ce.ref_id
				WHERE ce.kind = 'penalized' AND ce.ref_type = 'lyric'
					AND NOT l.reputation_penalized AND NOT ${HIDE_PENALTY_PREDICATE}`
			)
			.all<{ id: number; submitter_id: number | null }>()
		const submitters = [
			...new Set(
				[...due.results, ...lifted.results].flatMap((r) =>
					r.submitter_id === null ? [] : [r.submitter_id]
				)
			),
		]
		if (due.results.length + lifted.results.length === 0) {
			return { due: 0, lifted: 0, submitters: 0 }
		}
		await tx
			.prepare("SELECT id FROM users WHERE id = ANY(?::int[]) ORDER BY id FOR NO KEY UPDATE")
			.bind(submitters)
			.run()

		for (const r of due.results) await awardPenaltyXp({ ...env, DB: tx }, r.submitter_id, r.id)
		await revokePenaltyXp(
			{ ...env, DB: tx },
			lifted.results.map((r) => r.id)
		)
		await updateReputations({ ...env, DB: tx }, submitters)
		return { due: due.results.length, lifted: lifted.results.length, submitters: submitters.length }
	})

	if (changed.due + changed.lifted > 0) log.info("synced vote-hide penalties", changed)
}

export function calculateScore(
	lyricsId: number,
	votes: VoteWithUser[],
	loyalOnly = false
): LyricsScoreUpdate {
	let weightedSum = 0
	let totalWeight = 0
	let harshUpvotes = 0
	let generousUpvotes = 0

	for (const v of votes) {
		if (v.reputation < config.reputation.voteWeightFloor) continue
		const weight = v.is_self_vote ? v.reputation * config.reputation.selfVoteWeight : v.reputation
		// A zero-weight vote realises to nothing: skip it from score and diversity alike.
		if (weight <= 0) continue

		weightedSum += v.vote * weight
		totalWeight += weight

		// Track clustering for diversity bonus
		if (v.vote > 0) {
			if (v.avg_vote < 0) harshUpvotes++
			else generousUpvotes++
		}
	}

	const effectiveScore = totalWeight > 0 ? weightedSum / totalWeight : 0
	const diversityBonus = harshUpvotes > 0 && generousUpvotes > 0

	// Determine confidence level. A tier above "low" requires both enough votes
	// and a score clearing the floor, so "trusted" never lands on a marginal row.
	// This rule is also reproduced in SQL by backfill-confidence.ts; keep them in sync.
	let confidence: Confidence = "low"
	if (
		!loyalOnly &&
		votes.length >= config.reputation.minVotesForConfidence &&
		effectiveScore >= config.reputation.minScoreForConfidence
	) {
		confidence = diversityBonus ? "high" : "medium"
	}

	return {
		id: lyricsId,
		effective_score: effectiveScore,
		vote_count: votes.length,
		diversity_bonus: diversityBonus ? 1 : 0,
		confidence,
	}
}
