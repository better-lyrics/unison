import { config } from "@/config"
import { uncreditedSince } from "@/db/ai-songs"
import { creditedEventSql } from "@/db/contribution-events"
import { getFulfillmentStatsBySubmitter } from "@/db/fulfillments"
import { COUNTED_VOTER_PREDICATE, VOTE_COUNTS_NOW, countedFrom } from "@/db/predicates"
import { getSupporterStanding } from "@/db/supporter-standing"
import type { Env } from "@/types"
import { isLinkBlacklisted } from "@/utils/blacklist"
import { BADGES } from "./definitions"

const CREDITED_LYRIC = `submitter_id = ? AND deleted_at IS NULL
	AND NOT ${uncreditedSince("video_id", "created_at")}`

export interface BadgeProgress {
	current: number
	next: number | null
}

export interface BadgeEvaluation {
	earned: boolean
	tier?: number
	progress?: BadgeProgress
}

export type Evaluator = (env: Env, userId: number) => Promise<BadgeEvaluation>

const thresholdsByKey = new Map<string, number[]>()
for (const b of BADGES) {
	if (b.tiers)
		thresholdsByKey.set(
			b.key,
			b.tiers.map((t) => t.threshold)
		)
}

function thresholdsFor(key: string): number[] {
	const thresholds = thresholdsByKey.get(key)
	if (!thresholds) throw new Error(`no tiers defined for badge ${key}`)
	return thresholds
}

function tiered(current: number, thresholds: number[]): BadgeEvaluation {
	let tier = 0
	for (const t of thresholds) {
		if (current >= t) tier++
	}
	const next = tier < thresholds.length ? thresholds[tier] : null
	return { earned: tier > 0, tier: tier > 0 ? tier : undefined, progress: { current, next } }
}

async function scalar(env: Env, sql: string, ...params: unknown[]): Promise<number> {
	const row = await env.DB.prepare(sql)
		.bind(...params)
		.first<{ n: string | number }>()
	return Number(row?.n ?? 0)
}

export const DERIVATIONS: Record<string, Evaluator> = {
	supporter: async (env, userId) => ({
		earned: (await getSupporterStanding(env, userId))?.active ?? false,
	}),

	"verified-contributor": async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM lyrics WHERE ${CREDITED_LYRIC} AND confidence IN ('medium','high')`,
			userId
		)
		return tiered(count, thresholdsFor("verified-contributor"))
	},

	polyglot: async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(DISTINCT language) AS n FROM lyrics WHERE ${CREDITED_LYRIC} AND confidence IN ('medium','high') AND language IS NOT NULL`,
			userId
		)
		return tiered(count, thresholdsFor("polyglot"))
	},

	prolific: async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(DISTINCT video_id) AS n FROM lyrics WHERE ${CREDITED_LYRIC} AND reputation_penalized = FALSE`,
			userId
		)
		return tiered(count, thresholdsFor("prolific"))
	},

	firefighter: async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM request_fulfillments WHERE submitter_id = ? AND demand_snapshot >= ?
			   AND NOT ${uncreditedSince("video_id", "fulfilled_at")}`,
			userId,
			config.gamification.badges.firefighterMinDemand
		)
		return tiered(count, thresholdsFor("firefighter"))
	},

	"karaoke-master": async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM lyrics WHERE ${CREDITED_LYRIC} AND confidence IN ('medium','high') AND sync_type = 'richsync'`,
			userId
		)
		return tiered(count, thresholdsFor("karaoke-master"))
	},

	"line-dancer": async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM lyrics WHERE ${CREDITED_LYRIC} AND confidence IN ('medium','high') AND sync_type = 'linesync'`,
			userId
		)
		return tiered(count, thresholdsFor("line-dancer"))
	},

	"rarity-hunter": async (env, userId) => {
		const common = config.gamification.badges.rarityCommonLanguages
		const placeholders = common.map(() => "?").join(", ")
		const count = await scalar(
			env,
			`SELECT COUNT(DISTINCT language) AS n FROM lyrics
			 WHERE ${CREDITED_LYRIC} AND confidence IN ('medium','high')
			   AND language IS NOT NULL AND language NOT IN (${placeholders})`,
			userId,
			...common
		)
		return tiered(count, thresholdsFor("rarity-hunter"))
	},

	tastemaker: async (env, userId) => {
		const { winnerScore, earlyWindow } = config.gamification.badges.tastemaker
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM votes v
			 JOIN lyrics l ON l.id = v.lyrics_id
			 JOIN users u ON u.id = v.user_id
			 WHERE v.user_id = ? AND v.vote = 1 AND v.is_self_vote = 0 AND ${VOTE_COUNTS_NOW}
			   AND ${COUNTED_VOTER_PREDICATE}
			   AND NOT ${uncreditedSince("l.video_id", countedFrom("v"))}
			   AND l.deleted_at IS NULL AND l.effective_score >= ?
			   AND (SELECT COUNT(*) FROM votes v2 JOIN users u ON u.id = v2.user_id
				WHERE v2.lyrics_id = v.lyrics_id AND ${COUNTED_VOTER_PREDICATE}
					AND ${countedFrom("v2")} < ${countedFrom("v")}) < ?`,
			userId,
			winnerScore,
			earlyWindow
		)
		return tiered(count, thresholdsFor("tastemaker"))
	},

	guardian: async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM reports r
			 JOIN lyrics l ON l.id = r.lyrics_id
			 WHERE r.user_id = ?
			   AND (l.reputation_penalized = TRUE OR (l.deleted_at IS NOT NULL AND l.deleted_by_role = 'admin'))`,
			userId
		)
		return tiered(count, thresholdsFor("guardian"))
	},

	"fan-favorite": async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM lyrics WHERE ${CREDITED_LYRIC} AND (upvotes - downvotes) >= ?`,
			userId,
			config.gamification.badges.fanFavoriteMinNet
		)
		return { earned: count > 0 }
	},

	flawless: async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM lyrics WHERE ${CREDITED_LYRIC} AND downvotes = 0 AND upvotes >= ?`,
			userId,
			config.gamification.badges.flawlessMinVotes
		)
		return { earned: count > 0 }
	},

	perfectionist: async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM lyrics WHERE ${CREDITED_LYRIC} AND diversity_bonus = 1 AND effective_score >= ?`,
			userId,
			config.gamification.badges.perfectionistMinScore
		)
		return { earned: count > 0 }
	},

	"early-adopter": async (env, userId) => {
		const count = await scalar(
			env,
			"SELECT COUNT(*) AS n FROM users WHERE id = ? AND created_at < ?",
			userId,
			config.gamification.badges.earlyAdopterCutoff
		)
		return { earned: count > 0 }
	},

	"sharp-ear": async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM contribution_events
			 WHERE user_id = ? AND kind = 'consensus-vote' AND ${creditedEventSql()}`,
			userId
		)
		return tiered(count, thresholdsFor("sharp-ear"))
	},

	trailblazer: async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM contribution_events
			 WHERE user_id = ? AND kind = 'first-for-song' AND ${creditedEventSql()}`,
			userId
		)
		return tiered(count, thresholdsFor("trailblazer"))
	},

	"first-responder": async (env, userId) => {
		const { fulfilledCount } = await getFulfillmentStatsBySubmitter(env, userId)
		return tiered(fulfilledCount, thresholdsFor("first-responder"))
	},

	"most-loved": async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM lyrics WHERE ${CREDITED_LYRIC} AND effective_score >= 0.9 AND vote_count >= 25`,
			userId
		)
		return { earned: count > 0 }
	},

	"first-submission": async (env, userId) => {
		const count = await scalar(
			env,
			`SELECT COUNT(*) AS n FROM lyrics WHERE ${CREDITED_LYRIC}`,
			userId
		)
		return { earned: count > 0 }
	},

	committee: async (env, userId) => {
		const count = await scalar(
			env,
			"SELECT COUNT(*) AS n FROM committee_members WHERE user_id = ?",
			userId
		)
		return { earned: count > 0 }
	},

	community: async (env, userId) => {
		const row = await env.DB.prepare("SELECT key_id FROM users WHERE id = ?")
			.bind(userId)
			.first<{ key_id: string }>()
		return { earned: row !== null && isLinkBlacklisted(row.key_id) }
	},
}
