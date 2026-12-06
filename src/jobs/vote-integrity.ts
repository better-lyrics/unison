import { config } from "@/config"
import { setBannedMany } from "@/db/bans"
import { revokeConfidenceXpForLyrics } from "@/db/contribution-events"
import { evictFeedCaches } from "@/db/feed"
import { lapseUnqualifiedCases } from "@/db/flags"
import { cohortOrigins } from "@/db/key-origins"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { invalidateCacheForSubmitter } from "@/db/lyrics"
import { updateReputations } from "@/db/reputation"
import { type InvalidationSink, notifyInvalidated } from "@/db/serve-cache"
import {
	type CliquePair,
	type CohortKey,
	type UploadCohortCandidate,
	cliqueCaseKeys,
	cohortTargets,
	findCliquePairs,
	findCohortKeys,
	findUploadCohortKeys,
	freshKeyVotes,
	keyTargetVotes,
	openHolds,
} from "@/db/vote-cohorts"
import {
	type UndoStrikeResult,
	type UnsettledStrike,
	addStrikeHolds,
	claimHeldKeysForBan,
	findRivalVoters,
	findSuspectKeys,
	hasAnyStrike,
	hasRivalStrike,
	leftoverCohortBans,
	lyricsVotedByKeys,
	markStrikeSettled,
	recordCohortStrike,
	recordRivalStrikes,
	recordStrikes,
	revokeStrikeXp,
	staleLoyalLyrics,
	undoStrike,
	unfinishedCohortBans,
	unfinishedCohortUnbans,
	unsettledStrikes,
	votersOn,
} from "@/db/vote-strikes"
import { LOCK_NAMESPACE, advisoryXactLockIds, tryAdvisoryXactLock } from "@/infra/database"
import { Logger } from "@/infra/logger"
import { resyncVoteCounts } from "@/jobs/resync-vote-counts"
import { recalculateProviderVotesOf, recalculateScore, settleBans } from "@/jobs/score-updater"
import type { Env } from "@/types"
import { sha256Hex } from "@/utils/hash"
import type { CohortStrikeKind } from "@/utils/strike-kinds"
import { notify } from "@/utils/ntfy"
import {
	type CohortAction,
	type CohortDirection,
	type CohortEvidence,
	type UploadCohortPlan,
	cliqueGroups,
	coTargetingKeys,
	cohortNote,
	creationClusters,
	machinePaced,
	median,
	planUploadCohorts,
	uploadSpread,
} from "@/utils/vote-cohort"

const log = new Logger("cron")

export async function backfillVoteIntegrity(
	env: Env,
	now = Math.floor(Date.now() / 1000)
): Promise<{ strikes: number; keys: number } | null> {
	if (await hasAnyStrike(env)) return null
	return runVoteIntegrity(env, now, { all: true })
}

export const VOTE_INTEGRITY_LOCK: [number, number] = [LOCK_NAMESPACE.voteIntegrity, 1]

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
	const invalidated: InvalidationSink = new Map()
	try {
		for (const id of lyricsIds) await recalculateScore(env, id, { waitForLock: true, invalidated })
	} finally {
		notifyInvalidated(env, invalidated)
	}
	const scope = new Set([submitterId, ...keyIds, ...(await votersOn(env, lyricsIds))])
	await updateReputations(env, [...scope])
	// The struck keys' provider votes are reweighed now too, not at the next drift check.
	await recalculateProviderVotesOf(env, keyIds).catch((err) =>
		log.error("provider entry recalculation failed", { keys: keyIds.length, error: String(err) })
	)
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
		await setBannedMany(env, leftover, false, { cohortBansOnly: true })
		log.info("vote strike undo finished", { strikeId, actorId, keys: leftover.length })
		return "undone"
	}
	if (undone.result !== "undone" || undone.submitterId === null) return undone.result

	if (undone.bannedKeyIds.length > 0)
		await setBannedMany(env, undone.bannedKeyIds, false, { cohortBansOnly: true })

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
	kind: CohortCase["kind"]
	target: number
	action: CohortAction
	direction: CohortDirection | null
	keys: number
	held: number
	note: string
}

export interface CohortRun {
	skipped: boolean
	dryRun: boolean
	uploadDryRun: boolean
	freshVotes: number
	actions: CohortRunAction[]
}

const VOLUME_ALERT_KEY = "vote-integrity:volume-alert"
const DRY_RUN_ALERT_KEY = "vote-integrity:dry-run-alert"

export async function runCohortDetector(
	env: Env,
	now = Math.floor(Date.now() / 1000),
	opts: { dryRun?: boolean; uploadDryRun?: boolean } = {}
): Promise<CohortRun> {
	const dryRun = opts.dryRun ?? config.voteIntegrity.cohort.dryRun
	const uploadDryRun = opts.uploadDryRun ?? opts.dryRun ?? config.voteIntegrity.uploadCohort.dryRun
	const run = await withVoteIntegrityLock(env, false, () =>
		detectCohorts(env, now, { cohort: dryRun, upload_cohort: uploadDryRun })
	)
	return run ?? { skipped: true, dryRun, uploadDryRun, freshVotes: 0, actions: [] }
}

async function planSafely<T>(detector: string, plan: () => Promise<T[]>): Promise<T[]> {
	try {
		return await plan()
	} catch (err) {
		log.error("cohort read failed", { detector, error: String(err) })
		return []
	}
}

async function detectCohorts(
	env: Env,
	now: number,
	dry: Record<CohortRunAction["kind"], boolean>
): Promise<CohortRun> {
	const liveKinds = (Object.keys(dry) as CohortRunAction["kind"][]).filter((kind) => !dry[kind])
	await finishCohortUnbans(env)
	await finishCohortBans(env, liveKinds)
	if (liveKinds.length > 0) await settleLeftoverBans(env)
	const freshVotes = await alertOnVolume(env, now)
	const actions: CohortRunAction[] = []
	const handle = async (build: () => Promise<CohortCase>) => {
		const c = await build()
		const action = dry[c.kind] ? runAction(0, c) : await actOnCase(env, c, now)
		if (action) actions.push(action)
	}
	const votePlans = await planSafely("cohort", async () =>
		planCohorts(env, await findCohortKeys(env, now), now)
	)
	for (const group of votePlans) {
		await handle(() => voteCase(env, group, now)).catch((err) =>
			log.error("cohort action failed", { direction: group.direction, error: String(err) })
		)
	}
	const uploadPlans = await planSafely("upload_cohort", async () =>
		planUploadCohorts(await findUploadCohortKeys(env, now))
	)
	for (const group of uploadPlans) {
		await handle(() => uploadCase(env, group, now)).catch((err) =>
			log.error("upload cohort action failed", { keys: group.keys.length, error: String(err) })
		)
	}
	const run = {
		skipped: false,
		dryRun: dry.cohort,
		uploadDryRun: dry.upload_cohort,
		freshVotes,
		actions,
	}
	const acted = actions.filter((a) => a.action !== "hold")
	const dryActed = acted.filter((a) => dry[a.kind])
	if (dryActed.length > 0) await alertDryRun(env, dryActed)
	const live = actions.filter((a) => !dry[a.kind])
	if (live.length > 0) {
		await settlePendingStrikes(env, now)
		await evictFeedCaches(env)
		await invalidateCuratorLeaderboardCache(env)
		log.warn("vote cohorts acted", { actions: live.length, freshVotes })
	}
	await pageCohortActions(
		env,
		acted.filter((a) => !dry[a.kind])
	)
	return run
}

const PAGE_TITLE: Record<CohortRunAction["kind"], string> = {
	cohort: "Unison vote cohort",
	upload_cohort: "Unison upload cohort",
}

const byKind = (actions: CohortRunAction[]) =>
	(Object.keys(PAGE_TITLE) as CohortRunAction["kind"][])
		.map((kind) => ({ kind, actions: actions.filter((a) => a.kind === kind) }))
		.filter((group) => group.actions.length > 0)

async function pageCohortActions(env: Env, acted: CohortRunAction[]): Promise<void> {
	const fresh: CohortRunAction[] = []
	for (const action of acted) {
		const key = `vote-integrity:${action.kind}-alert:${action.target}`
		if ((await env.CACHE.get(key)) !== null) continue
		await env.CACHE.put(key, "1", {
			expirationTtl: config.voteIntegrity.cohort.volumeAlert.quietSec,
		})
		fresh.push(action)
	}
	for (const { kind, actions } of byKind(fresh)) {
		await notify(actions.map((a) => a.note).join("\n\n"), { title: PAGE_TITLE[kind] })
	}
}

async function alertDryRun(env: Env, actions: CohortRunAction[]): Promise<void> {
	log.warn("vote cohort dry run", {
		actions: actions.map((a) => ({
			kind: a.kind,
			action: a.action,
			direction: a.direction,
			keys: a.keys,
		})),
	})
	for (const group of byKind(actions)) {
		const quietKey =
			group.kind === "cohort" ? DRY_RUN_ALERT_KEY : `${DRY_RUN_ALERT_KEY}:${group.kind}`
		if ((await env.CACHE.get(quietKey)) !== null) continue
		await env.CACHE.put(quietKey, "1", {
			expirationTtl: config.voteIntegrity.cohort.volumeAlert.quietSec,
		})
		await notify(group.actions.map((a) => `Would have: ${a.note}`).join("\n\n"), {
			title: `${PAGE_TITLE[group.kind]} (dry run)`,
		})
	}
}

async function finishCohortUnbans(env: Env): Promise<void> {
	try {
		const keys = await unfinishedCohortUnbans(env)
		if (keys.length === 0) return
		await setBannedMany(env, keys, false, { cohortBansOnly: true })
		log.warn("cohort undo finished", { keys: keys.length })
	} catch (err) {
		log.error("cohort undo retry failed", { error: String(err) })
	}
}

async function finishCohortBans(env: Env, liveKinds: CohortStrikeKind[]): Promise<void> {
	for (const { strikeId, keyIds } of await unfinishedCohortBans(env, { liveKinds })) {
		try {
			await setBannedMany(env, keyIds, true, { cohortId: strikeId })
			log.warn("cohort ban finished", { strikeId, keys: keyIds.length })
		} catch (err) {
			log.error("cohort ban retry failed", { strikeId, error: String(err) })
		}
	}
}

async function settleLeftoverBans(env: Env): Promise<void> {
	const invalidated: InvalidationSink = new Map()
	try {
		await settleBans(env, undefined, invalidated)
	} catch (err) {
		log.error("ban settlement failed", { error: String(err) })
	} finally {
		notifyInvalidated(env, invalidated)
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
	action: CohortAction
	keys: CohortKey[]
}

async function planCohorts(env: Env, keys: CohortKey[], now: number): Promise<CohortPlan[]> {
	const { creationClusterSec, banClusterSec, banMinKeys, minKeys } = config.voteIntegrity.cohort
	const plans: CohortPlan[] = []
	for (const direction of ["down", "up"] as const) {
		const candidates = keys.filter((k) => k.direction === direction)
		const eligible = candidates.filter((k) => !k.exempt && machinePaced(k.medianGapSec))
		const banned = new Set<number>()
		for (const cluster of creationClusters(eligible, banClusterSec, banMinKeys)) {
			const shared = await sharingKeys(env, cluster, direction, now)
			const passing = cluster.filter((k) => shared.has(k.userId))
			for (const ban of creationClusters(passing, banClusterSec, banMinKeys)) {
				plans.push({ direction, action: "ban", keys: ban })
				for (const k of ban) banned.add(k.userId)
			}
		}
		const rest = candidates.filter((k) => !banned.has(k.userId))
		for (const cluster of creationClusters(rest, creationClusterSec, minKeys)) {
			const shared = await sharingKeys(env, cluster, direction, now)
			const passing = cluster.filter((k) => shared.has(k.userId))
			for (const hold of creationClusters(passing, creationClusterSec, minKeys)) {
				plans.push({ direction, action: "hold", keys: hold })
			}
		}
	}
	return plans
}

async function sharingKeys(
	env: Env,
	cluster: CohortKey[],
	direction: CohortDirection,
	now: number
): Promise<Set<number>> {
	const { windowSec, coTargetShare, banTargetShare, freshSubmitterSec } =
		config.voteIntegrity.cohort
	const rows = await keyTargetVotes(
		env,
		cluster.map((k) => k.userId),
		{
			since: now - windowSec,
			until: now,
			vote: direction === "up" ? 1 : -1,
			freshSubmitterSince: now - freshSubmitterSec,
		}
	)
	return coTargetingKeys(rows, cluster.length, coTargetShare, banTargetShare)
}

interface CohortCase {
	kind: "cohort" | "upload_cohort"
	action: CohortAction
	direction: CohortDirection | null
	keys: { userId: number; keyId: string }[]
	evidence: CohortEvidence
	target: number
	voteCount: number
}

async function originEvidence(
	env: Env,
	keys: { keyId: string }[]
): Promise<Pick<CohortEvidence, "topAsn" | "noEdgeKeys">> {
	const origins = await cohortOrigins(
		env,
		keys.map((k) => k.keyId)
	)
	return {
		...(origins.topAsn && {
			topAsn: { ...origins.topAsn, share: origins.topAsn.keys / keys.length },
		}),
		noEdgeKeys: origins.noEdgeKeys,
	}
}

async function voteCase(env: Env, plan: CohortPlan, now: number): Promise<CohortCase> {
	const { windowSec } = config.voteIntegrity.cohort
	const created = plan.keys.map((k) => k.createdAt)
	const targets = await cohortTargets(
		env,
		plan.keys.map((k) => k.userId),
		{ since: now - windowSec, until: now, vote: plan.direction === "up" ? 1 : -1 }
	)
	const totalVotes = plan.keys.reduce((sum, k) => sum + k.votes, 0)
	const directionVotes = plan.keys.reduce((sum, k) => sum + k.directionVotes, 0)
	const acted = plan.action === "ban" ? plan.keys.length : 0
	const evidence: CohortEvidence = {
		action: plan.action,
		direction: plan.direction,
		windowStart: now - windowSec,
		windowEnd: now,
		keyCount: acted,
		heldCount: plan.keys.length - acted,
		keyCreatedFrom: Math.min(...created),
		keyCreatedTo: Math.max(...created),
		votesPerKey: {
			median: median(plan.keys.map((k) => k.directionVotes)),
			max: Math.max(...plan.keys.map((k) => k.directionVotes)),
		},
		medianGapSec: median(
			plan.keys.flatMap((k) => (k.medianGapSec === null ? [] : [k.medianGapSec]))
		),
		directionShare: totalVotes === 0 ? null : directionVotes / totalVotes,
		...targets,
		...(await originEvidence(env, plan.keys)),
	}
	return {
		kind: "cohort",
		action: plan.action,
		direction: plan.direction,
		keys: plan.keys,
		evidence,
		target: evidence.curators[0]?.userId ?? plan.keys[0].userId,
		voteCount: directionVotes,
	}
}

async function uploadCase(
	env: Env,
	plan: UploadCohortPlan<UploadCohortCandidate>,
	now: number
): Promise<CohortCase> {
	const { windowSec, evidenceLyrics } = config.voteIntegrity.cohort
	const created = plan.keys.map((k) => k.createdAt)
	const lyricIds = plan.keys.flatMap((k) => k.lyricsIds).sort((a, b) => a - b)
	const acted = plan.action === "ban" ? plan.keys.length : 0
	const evidence: CohortEvidence = {
		action: plan.action,
		direction: null,
		windowStart: now - windowSec,
		windowEnd: now,
		keyCount: acted,
		heldCount: plan.keys.length - acted,
		keyCreatedFrom: Math.min(...created),
		keyCreatedTo: Math.max(...created),
		votesPerKey: { median: null, max: 0 },
		medianGapSec: null,
		directionShare: null,
		curatorCount: 0,
		lyricCount: lyricIds.length,
		curators: [],
		lyricIds: lyricIds.slice(0, evidenceLyrics),
		uploads: uploadSpread(plan.keys),
		...(await originEvidence(env, plan.keys)),
	}
	return {
		kind: "upload_cohort",
		action: plan.action,
		direction: null,
		keys: plan.keys,
		evidence,
		target: plan.keys[0].userId,
		voteCount: 0,
	}
}

async function actOnCase(env: Env, c: CohortCase, now: number): Promise<CohortRunAction | null> {
	if (c.action === "hold") return holdCase(env, c, now)
	const strikeId = await recordCohortStrike(env, {
		kind: c.kind,
		submitterId: c.target,
		keyCount: c.keys.length,
		voteCount: c.voteCount,
		heldIds: [],
		actedIds: c.keys.map((k) => k.userId),
		evidence: c.evidence,
		now,
	})
	await setBannedMany(
		env,
		c.keys.map((k) => k.keyId),
		true,
		{ cohortId: strikeId }
	)
	return runAction(strikeId, c)
}

async function holdCase(env: Env, c: CohortCase, now: number): Promise<CohortRunAction | null> {
	const held = await openHolds(
		env,
		c.keys.map((k) => k.userId),
		c.kind === "cohort" ? { kind: c.kind, targetId: c.target } : { kind: c.kind }
	)
	const fresh = c.keys.filter((k) => !held.has(k.userId))
	if (fresh.length === 0) return null
	const existing = Math.max(0, ...held.values())
	if (existing > 0) {
		await addStrikeHolds(
			env,
			existing,
			fresh.map((k) => k.userId),
			now
		)
		return null
	}
	const strikeId = await recordCohortStrike(env, {
		kind: c.kind,
		submitterId: c.target,
		keyCount: 0,
		voteCount: 0,
		heldIds: c.keys.map((k) => k.userId),
		actedIds: [],
		evidence: c.evidence,
		now,
	})
	return runAction(strikeId, c)
}

const runAction = (strikeId: number, c: CohortCase): CohortRunAction => ({
	strikeId,
	kind: c.kind,
	target: c.target,
	action: c.action,
	direction: c.direction,
	keys: c.evidence.keyCount,
	held: c.evidence.heldCount,
	note: cohortNote(c.evidence),
})

export async function runCliquePass(
	env: Env,
	now = Math.floor(Date.now() / 1000),
	opts: { dryRun?: boolean } = {}
): Promise<{ cases: number; keys: number }> {
	const dryRun = opts.dryRun ?? config.voteIntegrity.cohort.dryRun
	const found = await findCliquePairs(env, now)
	const result = await withVoteIntegrityLock(env, true, () =>
		recordCliques(env, now, found, dryRun)
	)
	return result ?? { cases: 0, keys: 0 }
}

async function firstDryRunSighting(env: Env, group: number[]): Promise<boolean> {
	const key = `vote-integrity:clique-alert:${sha256Hex(group.join(","))}`
	if ((await env.CACHE.get(key)) !== null) return false
	await env.CACHE.put(key, "1", { expirationTtl: config.voteIntegrity.clique.dryRunQuietSec })
	return true
}

async function recordCliques(
	env: Env,
	now: number,
	found: CliquePair[],
	dryRun: boolean
): Promise<{ cases: number; keys: number }> {
	const { windowSec, minKeys } = config.voteIntegrity.clique
	const known = await cliqueCaseKeys(env)
	const pairs = found.filter((p) => !known.has(p.a) && !known.has(p.b))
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
					minShared: inside.reduce((m, p) => Math.min(m, p.shared), Number.POSITIVE_INFINITY),
					minJaccard: inside.reduce((m, p) => Math.min(m, p.jaccard), Number.POSITIVE_INFINITY),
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
			if (!dryRun || (await firstDryRunSighting(env, group))) notes.push(cohortNote(evidence))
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
