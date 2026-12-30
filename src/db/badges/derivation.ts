import { config } from "@/config"
import { uncreditedSince } from "@/db/ai-songs"
import { creditedEventSql } from "@/db/contribution-events"
import { CREDITED_FULFILLMENT } from "@/db/fulfillments"
import { COUNTED_VOTER_PREDICATE, VOTE_COUNTS_NOW, countedFrom } from "@/db/predicates"
import { getSupporterStanding } from "@/db/supporter-standing"
import type { Env } from "@/types"
import { isLinkBlacklisted } from "@/utils/blacklist"
import { BADGES } from "./definitions"

const CREDITED_LYRIC = `deleted_at IS NULL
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

function tiered(current: number, thresholds: number[]): BadgeEvaluation {
	let tier = 0
	for (const t of thresholds) {
		if (current >= t) tier++
	}
	const next = tier < thresholds.length ? thresholds[tier] : null
	return { earned: tier > 0, tier: tier > 0 ? tier : undefined, progress: { current, next } }
}

interface CountRule {
	from: string
	user: string
	where?: string
	params?: (string | number)[]
	count?: string
}

const badges = config.gamification.badges
const VERIFIED_LYRIC = `${CREDITED_LYRIC} AND confidence IN ('medium','high')`

const lyrics = (where: string, params: (string | number)[] = [], count?: string): CountRule => ({
	from: "lyrics",
	user: "submitter_id",
	where,
	params,
	count,
})

const events = (kind: string): CountRule => ({
	from: "contribution_events",
	user: "user_id",
	where: `kind = '${kind}' AND ${creditedEventSql()}`,
})

/** What each badge counts. Badges with tiers climb them by the count, the others need one. */
const COUNT_RULES: Record<string, CountRule> = {
	"verified-contributor": lyrics(VERIFIED_LYRIC),
	polyglot: lyrics(`${VERIFIED_LYRIC} AND language IS NOT NULL`, [], "COUNT(DISTINCT language)"),
	prolific: lyrics(
		`${CREDITED_LYRIC} AND reputation_penalized = FALSE`,
		[],
		"COUNT(DISTINCT video_id)"
	),
	firefighter: {
		from: "request_fulfillments",
		user: "submitter_id",
		where: `demand_snapshot >= ? AND NOT ${uncreditedSince("video_id", "fulfilled_at")}`,
		params: [badges.firefighterMinDemand],
	},
	"karaoke-master": lyrics(`${VERIFIED_LYRIC} AND sync_type = 'richsync'`),
	"line-dancer": lyrics(`${VERIFIED_LYRIC} AND sync_type = 'linesync'`),
	"rarity-hunter": lyrics(
		`${VERIFIED_LYRIC} AND language IS NOT NULL
			AND language NOT IN (${badges.rarityCommonLanguages.map(() => "?").join(", ")})`,
		[...badges.rarityCommonLanguages],
		"COUNT(DISTINCT language)"
	),
	tastemaker: {
		from: `votes v
			JOIN lyrics l ON l.id = v.lyrics_id
			JOIN users u ON u.id = v.user_id`,
		user: "v.user_id",
		where: `v.vote = 1 AND v.is_self_vote = 0 AND ${VOTE_COUNTS_NOW}
			AND ${COUNTED_VOTER_PREDICATE}
			AND NOT ${uncreditedSince("l.video_id", countedFrom("v"))}
			AND l.deleted_at IS NULL AND l.effective_score >= ?
			AND (SELECT COUNT(*) FROM votes v2 JOIN users u ON u.id = v2.user_id
				WHERE v2.lyrics_id = v.lyrics_id AND ${COUNTED_VOTER_PREDICATE}
					AND ${countedFrom("v2")} < ${countedFrom("v")}) < ?`,
		params: [badges.tastemaker.winnerScore, badges.tastemaker.earlyWindow],
	},
	guardian: {
		from: "reports r JOIN lyrics l ON l.id = r.lyrics_id",
		user: "r.user_id",
		where: `(l.reputation_penalized = TRUE
			OR (l.deleted_at IS NOT NULL AND l.deleted_by_role = 'admin'))`,
	},
	"fan-favorite": lyrics(`${CREDITED_LYRIC} AND (upvotes - downvotes) >= ?`, [
		badges.fanFavoriteMinNet,
	]),
	flawless: lyrics(`${CREDITED_LYRIC} AND downvotes = 0 AND upvotes >= ?`, [
		badges.flawlessMinVotes,
	]),
	perfectionist: lyrics(`${CREDITED_LYRIC} AND diversity_bonus = 1 AND effective_score >= ?`, [
		badges.perfectionistMinScore,
	]),
	"early-adopter": {
		from: "users",
		user: "id",
		where: "created_at < ?",
		params: [badges.earlyAdopterCutoff],
	},
	"sharp-ear": events("consensus-vote"),
	trailblazer: events("first-for-song"),
	"first-responder": { ...CREDITED_FULFILLMENT, user: "f.submitter_id" },
	"most-loved": lyrics(`${CREDITED_LYRIC} AND effective_score >= 0.9 AND vote_count >= 25`),
	"first-submission": lyrics(CREDITED_LYRIC),
	committee: { from: "committee_members", user: "user_id" },
}

function evaluate(key: string, count: number): BadgeEvaluation {
	const thresholds = thresholdsByKey.get(key)
	return thresholds ? tiered(count, thresholds) : { earned: count > 0 }
}

const countRule =
	(key: string, rule: CountRule): Evaluator =>
	async (env, userId) => {
		const row = await env.DB.prepare(
			`SELECT ${rule.count ?? "COUNT(*)"} AS n FROM ${rule.from}
			WHERE ${rule.user} = ? AND ${rule.where ?? "TRUE"}`
		)
			.bind(userId, ...(rule.params ?? []))
			.first<{ n: string | number }>()
		return evaluate(key, Number(row?.n ?? 0))
	}

/** Runs one badge's rule over many users in a single read. Users who have not earned it are left out. */
export async function evaluateForUsers(
	env: Env,
	key: string,
	userIds: number[]
): Promise<Map<number, BadgeEvaluation>> {
	const rule = COUNT_RULES[key]
	if (!rule) throw new Error(`badge ${key} has no count rule`)
	const { results } = await env.DB.prepare(
		`SELECT ${rule.user} AS user_id, ${rule.count ?? "COUNT(*)"} AS n FROM ${rule.from}
		WHERE ${rule.user} = ANY(?::int[]) AND ${rule.where ?? "TRUE"}
		GROUP BY ${rule.user}`
	)
		.bind(userIds, ...(rule.params ?? []))
		.all<{ user_id: number; n: string | number }>()
	return new Map(
		results
			.map((r) => [r.user_id, evaluate(key, Number(r.n))] as const)
			.filter(([, evaluation]) => evaluation.earned)
	)
}

export const DERIVATIONS: Record<string, Evaluator> = {
	supporter: async (env, userId) => ({
		earned: (await getSupporterStanding(env, userId))?.active ?? false,
	}),
	community: async (env, userId) => {
		const row = await env.DB.prepare("SELECT key_id FROM users WHERE id = ?")
			.bind(userId)
			.first<{ key_id: string }>()
		return { earned: row !== null && isLinkBlacklisted(row.key_id) }
	},
	...Object.fromEntries(
		Object.entries(COUNT_RULES).map(([key, rule]) => [key, countRule(key, rule)])
	),
}
