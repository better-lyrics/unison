import { revokeConfidenceXpForLyrics } from "@/db/contribution-events"
import { evictFeedCaches } from "@/db/feed"
import { lapseUnqualifiedCases } from "@/db/flags"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { invalidateCacheForSubmitter } from "@/db/lyrics"
import { updateReputations } from "@/db/reputation"
import {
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
	staleLoyalLyrics,
	undoStrike,
	unsettledStrikes,
	votersOn,
} from "@/db/vote-strikes"
import { Logger } from "@/infra/logger"
import { resyncVoteCounts } from "@/jobs/resync-vote-counts"
import { recalculateScore, settleBans } from "@/jobs/score-updater"
import type { Env } from "@/types"

const log = new Logger("cron")

export async function backfillVoteIntegrity(
	env: Env,
	now = Math.floor(Date.now() / 1000)
): Promise<{ strikes: number; keys: number } | null> {
	if (await hasAnyStrike(env)) return null
	return runVoteIntegrity(env, now, { all: true })
}

export async function runVoteIntegrity(
	env: Env,
	now = Math.floor(Date.now() / 1000),
	opts: { all?: boolean } = {}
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

	let settled = 0
	for (const strike of await unsettledStrikes(env)) {
		try {
			await settleStrike(env, strike, now)
			settled++
		} catch (err) {
			log.error("vote strike settle failed", { strikeId: strike.id, error: String(err) })
		}
	}
	const swept = await sweepLoyalLyrics(env)
	const lapsed = recorded.length === 0 ? 0 : await lapseAfterDiscounts(env)
	if (settled === 0 && swept === 0 && resynced === 0 && bans === 0 && lapsed === 0) return result

	await evictFeedCaches(env)
	await invalidateCuratorLeaderboardCache(env)
	log.info("vote integrity", { ...result, settled, swept, resynced, bans, lapsed })
	return result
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
	for (const id of lyricsIds) await recalculateScore(env, id, { waitForLock: true })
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
	if (undone.result !== "undone" || undone.submitterId === null) return undone.result

	await refreshVotedLyrics(env, undone.submitterId, undone.keyIds)
	if (undone.repeatChanged && undone.submitterKeyId !== null) {
		await invalidateCacheForSubmitter(env, undone.submitterKeyId)
	}
	await evictFeedCaches(env)
	await invalidateCuratorLeaderboardCache(env)
	log.info("vote strike undone", { strikeId, actorId, keys: undone.keyIds.length })
	return undone.result
}
