import { config } from "@/config"
import { setBannedMany } from "@/db/bans"
import { revokeConfidenceXpForLyrics } from "@/db/contribution-events"
import { evictFeedCaches } from "@/db/feed"
import { lapseUnqualifiedCases } from "@/db/flags"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { invalidateCacheForSubmitter } from "@/db/lyrics"
import { updateReputations } from "@/db/reputation"
import {
	type CohortMember,
	cohortTargets,
	findCliquePairs,
	cliqueCaseKeys,
	findCohortMembers,
	freshKeyVotes,
} from "@/db/vote-cohorts"
import {
	type SuspectKey,
	type UndoStrikeResult,
	type UnsettledStrike,
	findRivalVoters,
	findSuspectKeys,
	hasAnyStrike,
	hasRivalStrike,
	lyricsVotedByKeys,
	markStrikeSettled,
	recordRivalStrikes,
	recordStrikes,
	revokeStrikeXp,
	claimHeldKeysForBan,
	leftoverCohortBans,
	recordCohortStrike,
	staleLoyalLyrics,
	undoStrike,
	unfinishedCohortBans,
	unsettledStrikes,
	votersOn,
} from "@/db/vote-strikes"
import { notifyLyricsInvalidated } from "@/infra/blyrics-api"
import { advisoryXactLockIds, tryAdvisoryXactLock } from "@/infra/database"
import { Logger } from "@/infra/logger"
import { resyncVoteCounts } from "@/jobs/resync-vote-counts"
import { recalculateScore, settleBans } from "@/jobs/score-updater"
import type { Env } from "@/types"
import { notify } from "@/utils/ntfy"
import {
	type CohortAction,
	type CohortDirection,
	type CohortEvidence,
	cliqueGroups,
	cohortAction,
	cohortNote,
	median,
} from "@/utils/vote-cohort"

const log = new Logger("cron")

export async function backfillVoteIntegrity(
	env: Env,
	now = Math.floor(Date.now() / 1000)
): Promise<{ strikes: number; keys: number } | null> {
	if (await hasAnyStrike(env)) return null
	return runVoteIntegrity(env, now, { all: true })
}

export const VOTE_INTEGRITY_LOCK: [number, number] = [5302, 1]

async function withVoteIntegrityLock<T>(
	env: Env,
	wait: boolean,
	run: () => Promise<T>
): Promise<T | null> {
	return env.DB.transaction(async (tx) => {
		if (wait) await advisoryXactLockIds(tx, ...VOTE_INTEGRITY_LOCK)
		else if (!(await tryAdvisoryXactLock(tx, ...VOTE_INTEGRITY_LOCK))) return null
		return run()
	})
}

export async function runVoteIntegrity(
	env: Env,
	now = Math.floor(Date.now() / 1000),
	opts: { all?: boolean } = {}
): Promise<{ strikes: number; keys: number }> {
	const result = await withVoteIntegrityLock(env, true, () => detectAndSettle(env, now, opts))
	return result ?? { strikes: 0, keys: 0 }
}

async function detectAndSettle(
	env: Env,
	now: number,
	opts: { all?: boolean }
): Promise<{ strikes: number; keys: number }> {
	const bans = await settleBans(env).catch((err) => {
		log.error("ban settlement failed", { error: String(err) })
		return 0
	})
	const suspects = await findSuspectKeys(env, { now, all: opts.all })
	const recorded = suspects.length > 0 ? await recordStrikes(env, suspects, now) : []
	const rivalStrikes = await strikeRivals(env, now, opts.all)
	const result = {
		strikes: recorded.length + rivalStrikes.length,
		keys: recorded.reduce((sum, s) => sum + s.keyIds.length, 0),
	}
	const resynced = await resyncVoteCounts(env)
		.then((r) => r.repaired)
		.catch((err) => {
			log.error("vote count resync failed", { error: String(err) })
			return 0
		})

	const settled = await settlePendingStrikes(env, now)
	const swept = await sweepLoyalLyrics(env)
	const lapsed = recorded.length === 0 ? 0 : await lapseAfterDiscounts(env)
	if (settled === 0 && swept === 0 && resynced === 0 && bans === 0 && lapsed === 0) return result

	await evictFeedCaches(env)
	await invalidateCuratorLeaderboardCache(env)
	log.info("vote integrity", { ...result, settled, swept, resynced, bans, lapsed })
	return result
}

async function settlePendingStrikes(env: Env, now: number): Promise<number> {
	let settled = 0
	for (const strike of await unsettledStrikes(env)) {
		try {
			await settleStrike(env, strike, now)
			settled++
		} catch (err) {
			log.error("vote strike settle failed", { strikeId: strike.id, error: String(err) })
		}
	}
	return settled
}

async function lapseAfterDiscounts(env: Env): Promise<number> {
	try {
		return (await lapseUnqualifiedCases(env)).length
	} catch (err) {
		log.error("report case lapse failed", { error: String(err) })
		return 0
	}
}

async function strikeRivals(env: Env, now: number, all?: boolean) {
	try {
		const rivals = await findRivalVoters(env, { now, all })
		return rivals.length > 0 ? await recordRivalStrikes(env, rivals, now) : []
	} catch (err) {
		log.error("rival detection failed", { error: String(err) })
		return []
	}
}

export async function backfillRivalStrikes(
	env: Env,
	now = Math.floor(Date.now() / 1000)
): Promise<number | null> {
	if (await hasRivalStrike(env)) return null
	const voters = await findRivalVoters(env, { now, all: true })
	return voters.length > 0 ? (await recordRivalStrikes(env, voters, now)).length : 0
}

async function sweepLoyalLyrics(env: Env): Promise<number> {
	const recalculated: { lyricsId: number; submitterId: number | null }[] = []
	for (const lyric of await staleLoyalLyrics(env)) {
		try {
			await recalculateScore(env, lyric.id, { waitForLock: true })
			recalculated.push({ lyricsId: lyric.id, submitterId: lyric.submitterId })
		} catch (err) {
			log.error("loyal sweep recalculation failed", { lyricsId: lyric.id, error: String(err) })
		}
	}
	await revokeConfidenceXpForLyrics(env, recalculated)
	return recalculated.length
}

async function settleStrike(env: Env, strike: UnsettledStrike, now: number): Promise<void> {
	await refreshVotedLyrics(env, strike.submitterId, strike.keyIds)
	await revokeStrikeXp(env, strike.id)
	if (strike.repeat) await invalidateCacheForSubmitter(env, strike.submitterKeyId)
	await markStrikeSettled(env, strike, now)
}

async function refreshVotedLyrics(env: Env, submitterId: number, keyIds: number[]): Promise<void> {
	const lyricsIds = await lyricsVotedByKeys(env, keyIds)
	const invalidated = new Set<string>()
	try {
		for (const id of lyricsIds) await recalculateScore(env, id, { waitForLock: true, invalidated })
	} finally {
		notifyLyricsInvalidated(env, [...invalidated])
	}
	const scope = new Set([submitterId, ...keyIds, ...(await votersOn(env, lyricsIds))])
	await updateReputations(env, [...scope])
}

export async function undoVoteStrike(
	env: Env,
	strikeId: number,
	actorId: number,
	now = Math.floor(Date.now() / 1000)
): Promise<UndoStrikeResult> {
	const undone = await undoStrike(env, strikeId, actorId, now)
	if (undone.result === "already_undone") {
		const leftover = await leftoverCohortBans(env, strikeId)
		if (leftover.length === 0) return undone.result
		await setBannedMany(env, leftover, false)
		log.info("vote strike undo finished", { strikeId, actorId, keys: leftover.length })
		return "undone"
	}
	if (undone.result !== "undone" || undone.submitterId === null) return undone.result

	if (undone.bannedKeyIds.length > 0) await setBannedMany(env, undone.bannedKeyIds, false)

	await refreshVotedLyrics(env, undone.submitterId, undone.keyIds)
	if (undone.repeatChanged && undone.submitterKeyId !== null) {
		await invalidateCacheForSubmitter(env, undone.submitterKeyId)
	}
	await evictFeedCaches(env)
	await invalidateCuratorLeaderboardCache(env)
	log.info("vote strike undone", { strikeId, actorId, keys: undone.keyIds.length })
	return undone.result
}

export type HeldBanOutcome = "banned" | "not_found" | "already_undone" | "nothing_held"

export async function banHeldVoters(
	env: Env,
	strikeId: number,
	actorId: number
): Promise<HeldBanOutcome> {
	const claim = await claimHeldKeysForBan(env, strikeId, actorId)
	if (claim.result !== "ban") return claim.result
	await setBannedMany(env, claim.keyIds, true, { cohortId: strikeId })
	log.info("held voters banned", { strikeId, actorId, keys: claim.keyIds.length })
	return "banned"
}

export interface CohortRunAction {
	strikeId: number
	action: CohortAction
	direction: CohortDirection
	keys: number
	held: number
	note: string
}

export interface CohortRun {
	skipped: boolean
	dryRun: boolean
	freshVotes: number
	actions: CohortRunAction[]
}

const VOLUME_ALERT_KEY = "vote-integrity:volume-alert"
const DRY_RUN_ALERT_KEY = "vote-integrity:dry-run-alert"

export async function runCohortDetector(
	env: Env,
	now = Math.floor(Date.now() / 1000),
	opts: { dryRun?: boolean } = {}
): Promise<CohortRun> {
	const dryRun = opts.dryRun ?? config.voteIntegrity.cohort.dryRun
	const run = await withVoteIntegrityLock(env, false, () => detectCohorts(env, now, dryRun))
	return run ?? { skipped: true, dryRun, freshVotes: 0, actions: [] }
}

async function detectCohorts(env: Env, now: number, dryRun: boolean): Promise<CohortRun> {
	if (!dryRun) {
		await settleLeftoverBans(env)
		await finishCohortBans(env)
	}
	const freshVotes = await alertOnVolume(env, now)
	const members = await findCohortMembers(env, now)
	const actions: CohortRunAction[] = []
	for (const group of planCohorts(members)) {
		try {
			actions.push(
				...(dryRun ? await previewCohort(env, group, now) : await actOnCohort(env, group, now))
			)
		} catch (err) {
			log.error("cohort action failed", {
				direction: group.direction,
				kind: group.kind,
				error: String(err),
			})
		}
	}
	const acted = actions.filter((a) => a.action !== "hold")
	if (dryRun) {
		if (acted.length > 0) await alertDryRun(env, acted)
		return { skipped: false, dryRun, freshVotes, actions }
	}
	if (actions.length > 0) {
		await settlePendingStrikes(env, now)
		await evictFeedCaches(env)
		await invalidateCuratorLeaderboardCache(env)
		log.warn("vote cohorts acted", { actions: actions.length, freshVotes })
	}
	if (acted.length > 0) {
		await notify(acted.map((a) => a.note).join("\n\n"), { title: "Unison vote cohort" })
	}
	return { skipped: false, dryRun, freshVotes, actions }
}

async function alertDryRun(env: Env, actions: CohortRunAction[]): Promise<void> {
	log.warn("vote cohort dry run", {
		actions: actions.map((a) => ({ action: a.action, direction: a.direction, keys: a.keys })),
	})
	if ((await env.CACHE.get(DRY_RUN_ALERT_KEY)) !== null) return
	await env.CACHE.put(DRY_RUN_ALERT_KEY, "1", {
		expirationTtl: config.voteIntegrity.cohort.volumeAlert.quietSec,
	})
	await notify(actions.map((a) => `Would have: ${a.note}`).join("\n\n"), {
		title: "Unison vote cohort (dry run)",
	})
}

async function finishCohortBans(env: Env): Promise<void> {
	for (const { strikeId, keyIds } of await unfinishedCohortBans(env)) {
		try {
			await setBannedMany(env, keyIds, true, { cohortId: strikeId })
			log.warn("cohort ban finished", { strikeId, keys: keyIds.length })
		} catch (err) {
			log.error("cohort ban retry failed", { strikeId, error: String(err) })
		}
	}
}

async function settleLeftoverBans(env: Env): Promise<void> {
	const invalidated = new Set<string>()
	try {
		await settleBans(env, undefined, invalidated)
	} catch (err) {
		log.error("ban settlement failed", { error: String(err) })
	} finally {
		notifyLyricsInvalidated(env, [...invalidated])
	}
}

async function alertOnVolume(env: Env, now: number): Promise<number> {
	const { freshVotesPerHour: threshold, quietSec } = config.voteIntegrity.cohort.volumeAlert
	const votes = await freshKeyVotes(env, now)
	if (votes < threshold || (await env.CACHE.get(VOLUME_ALERT_KEY)) !== null) return votes
	await env.CACHE.put(VOLUME_ALERT_KEY, JSON.stringify({ at: now, votes, threshold }), {
		expirationTtl: quietSec,
	})
	log.warn("fresh key vote volume", { votes, threshold })
	await notify(
		`Keys under a day old cast ${votes} votes in the last hour (alert level ${threshold}).`,
		{ title: "Unison vote volume" }
	)
	return votes
}

export async function readVolumeAlert(
	env: Env
): Promise<{ at: number; votes: number; threshold: number } | null> {
	const raw = await env.CACHE.get(VOLUME_ALERT_KEY)
	return raw === null ? null : JSON.parse(raw)
}

interface CohortPlan {
	direction: CohortDirection
	kind: "ban" | "discount"
	acted: CohortMember[]
	held: CohortMember[]
}

const ACTION_RANK: Record<CohortAction, number> = { ban: 2, discount: 1, hold: 0 }

function planCohorts(members: CohortMember[]): CohortPlan[] {
	const chosen = new Map<number, { member: CohortMember; action: CohortAction }>()
	for (const member of members) {
		const action = cohortAction(member)
		const current = chosen.get(member.userId)
		const better =
			!current ||
			ACTION_RANK[action] > ACTION_RANK[current.action] ||
			(action === current.action && member.direction === "down")
		if (better) chosen.set(member.userId, { member, action })
	}
	const plans: CohortPlan[] = (["down", "up"] as const).map((direction) => ({
		direction,
		kind: "ban",
		acted: [],
		held: [],
	}))
	const discount: CohortPlan = { direction: "up", kind: "discount", acted: [], held: [] }
	for (const { member, action } of chosen.values()) {
		const plan = plans.find((p) => p.direction === member.direction) as CohortPlan
		if (action === "ban") plan.acted.push(member)
		else if (action === "discount") discount.acted.push(member)
		else plan.held.push(member)
	}
	return [...plans, discount].filter((p) => p.acted.length + p.held.length > 0)
}

async function evidenceFor(
	env: Env,
	plan: { direction: CohortDirection; acted: CohortMember[]; held: CohortMember[] },
	action: CohortAction,
	now: number
): Promise<CohortEvidence> {
	const { windowSec } = config.voteIntegrity.cohort
	const everyone = [...plan.acted, ...plan.held]
	const sample = plan.acted.length > 0 ? plan.acted : plan.held
	const created = sample.map((m) => m.keyCreatedAt)
	const targets = await cohortTargets(
		env,
		everyone.map((m) => m.userId),
		{ since: now - windowSec, until: now, vote: plan.direction === "up" ? 1 : -1 }
	)
	const totalVotes = everyone.reduce((sum, m) => sum + m.votes, 0)
	return {
		action,
		direction: plan.direction,
		windowStart: now - windowSec,
		windowEnd: now,
		keyCount: plan.acted.length,
		heldCount: plan.held.length,
		keyCreatedFrom: Math.min(...created),
		keyCreatedTo: Math.max(...created),
		votesPerKey: {
			median: median(sample.map((m) => m.directionVotes)),
			max: Math.max(...sample.map((m) => m.directionVotes)),
		},
		medianGapSec: median(sample.flatMap((m) => (m.medianGapSec === null ? [] : [m.medianGapSec]))),
		directionShare:
			totalVotes === 0 ? null : everyone.reduce((sum, m) => sum + m.directionVotes, 0) / totalVotes,
		...targets,
	}
}

async function actOnCohort(env: Env, plan: CohortPlan, now: number): Promise<CohortRunAction[]> {
	if (plan.kind === "discount") return discountCohort(env, plan, now)
	const action: CohortAction = plan.acted.length > 0 ? "ban" : "hold"
	const evidence = await evidenceFor(env, plan, action, now)
	const strikeId = await recordCohortStrike(env, {
		kind: "cohort",
		submitterId:
			evidence.curators[0]?.userId ?? plan.acted[0]?.topSubmitterId ?? plan.held[0].topSubmitterId,
		keyCount: plan.acted.length,
		voteCount: plan.acted.reduce((sum, m) => sum + m.directionVotes, 0),
		heldIds: plan.held.map((m) => m.userId),
		actedIds: plan.acted.map((m) => m.userId),
		evidence,
		now,
	})
	if (plan.acted.length > 0) {
		await setBannedMany(
			env,
			plan.acted.map((m) => m.keyId),
			true,
			{ cohortId: strikeId }
		)
	}
	return [
		{
			strikeId,
			action,
			direction: plan.direction,
			keys: plan.acted.length,
			held: plan.held.length,
			note: cohortNote(evidence),
		},
	]
}

async function previewCohort(env: Env, plan: CohortPlan, now: number): Promise<CohortRunAction[]> {
	const action: CohortAction =
		plan.kind === "discount" ? "discount" : plan.acted.length > 0 ? "ban" : "hold"
	const evidence = await evidenceFor(env, plan, action, now)
	return [
		{
			strikeId: 0,
			action,
			direction: plan.direction,
			keys: plan.acted.length,
			held: plan.held.length,
			note: cohortNote(evidence),
		},
	]
}

async function discountCohort(env: Env, plan: CohortPlan, now: number): Promise<CohortRunAction[]> {
	const bySubmitter = new Map<number, CohortMember[]>()
	for (const member of plan.acted) {
		const group = bySubmitter.get(member.topSubmitterId) ?? []
		group.push(member)
		bySubmitter.set(member.topSubmitterId, group)
	}
	const evidence = new Map<number, CohortEvidence>()
	for (const [submitterId, group] of bySubmitter) {
		evidence.set(
			submitterId,
			await evidenceFor(env, { direction: "up", acted: group, held: [] }, "discount", now)
		)
	}
	const suspects: SuspectKey[] = plan.acted.map((m) => ({
		userId: m.userId,
		submitterId: m.topSubmitterId,
		votes: m.directionVotes,
		ring: false,
		serial: false,
		cohort: true,
		lastVoteAt: m.lastVoteAt,
	}))
	const recorded = await recordStrikes(env, suspects, now, evidence)
	return recorded.map((strike) => ({
		strikeId: strike.strikeId,
		action: "discount" as const,
		direction: "up" as const,
		keys: strike.keyIds.length,
		held: 0,
		note: cohortNote(evidence.get(strike.submitterId) as CohortEvidence),
	}))
}

export async function runCliquePass(
	env: Env,
	now = Math.floor(Date.now() / 1000),
	opts: { dryRun?: boolean } = {}
): Promise<{ cases: number; keys: number }> {
	const dryRun = opts.dryRun ?? config.voteIntegrity.cohort.dryRun
	const result = await withVoteIntegrityLock(env, true, () => findCliques(env, now, dryRun))
	return result ?? { cases: 0, keys: 0 }
}

async function findCliques(
	env: Env,
	now: number,
	dryRun: boolean
): Promise<{ cases: number; keys: number }> {
	const { windowSec, minKeys } = config.voteIntegrity.clique
	const known = await cliqueCaseKeys(env)
	const pairs = (await findCliquePairs(env, now)).filter((p) => !known.has(p.a) && !known.has(p.b))
	const groups = cliqueGroups(
		pairs.map((p) => [p.a, p.b]),
		minKeys
	)
	const notes: string[] = []
	let keys = 0
	for (const group of groups) {
		try {
			const members = new Set(group)
			const inside = pairs.filter((p) => members.has(p.a) && members.has(p.b))
			const targets = await cohortTargets(env, group, {
				since: now - windowSec,
				until: now,
				vote: null,
				minKeysPerLyric: 2,
			})
			const evidence: CohortEvidence = {
				action: "clique",
				direction: null,
				windowStart: now - windowSec,
				windowEnd: now,
				keyCount: group.length,
				heldCount: group.length,
				keyCreatedFrom: null,
				keyCreatedTo: null,
				votesPerKey: { median: null, max: 0 },
				medianGapSec: null,
				directionShare: null,
				...targets,
				pairs: {
					count: inside.length,
					minShared: Math.min(...inside.map((p) => p.shared)),
					minJaccard: Math.min(...inside.map((p) => p.jaccard)),
				},
			}
			if (!dryRun) {
				await recordCohortStrike(env, {
					kind: "clique",
					submitterId: targets.curators[0]?.userId ?? group[0],
					keyCount: 0,
					voteCount: inside.reduce((sum, p) => sum + p.shared, 0),
					heldIds: group,
					actedIds: [],
					evidence,
					now,
				})
			}
			notes.push(cohortNote(evidence))
			keys += group.length
		} catch (err) {
			log.error("clique case failed", { keys: group.length, error: String(err) })
		}
	}
	if (notes.length > 0) {
		log.warn("vote cliques found", { cases: notes.length, keys, dryRun })
		await notify(notes.join("\n\n"), {
			title: dryRun ? "Unison vote clique (dry run)" : "Unison vote clique",
		})
	}
	return { cases: notes.length, keys }
}
