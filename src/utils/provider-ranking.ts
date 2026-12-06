import { config } from "@/config"
import type { Confidence } from "@/types"
import type { SyncKind } from "@/utils/sync-type"

/** The extension's LyricSourceKey strings, in today's default order. */
export const SOURCE_KEYS = [
	"bLyrics-richsynced",
	"unison-richsynced",
	"spicy-richsynced",
	"binimum-richsynced",
	"unison-wordsynced",
	"portato-richsynced",
	"bLyrics-synced",
	"unison-synced",
	"spicy-synced",
	"yt-captions",
	"binimum-synced",
	"lrclib-synced",
	"legato-synced",
	"yt-lyrics",
	"unison-plain",
	"lrclib-plain",
] as const

export type SourceKey = (typeof SOURCE_KEYS)[number]

export const SYNC_KINDS: readonly SyncKind[] = ["syllable", "word", "line", "unsynced"]

export const PROVIDER_REPORT_REASONS = ["wrong_song", "bad_sync", "other"] as const
export type ProviderReportReason = (typeof PROVIDER_REPORT_REASONS)[number]

const FINGERPRINT = /^blf1:[0-9a-f]{64}$/
const VIDEO_ID = /^[A-Za-z0-9_-]{1,64}$/

export const isSourceKey = (value: unknown): value is SourceKey =>
	typeof value === "string" && (SOURCE_KEYS as readonly string[]).includes(value)

/** Unison's own keys: a Unison lyric is voted on by its id, never as a provider entry. */
export const isUnisonSourceKey = (key: string): boolean => key.startsWith("unison-")

export const isSyncKind = (value: unknown): value is SyncKind =>
	typeof value === "string" && (SYNC_KINDS as readonly string[]).includes(value)

export const isFingerprint = (value: unknown): value is string =>
	typeof value === "string" && FINGERPRINT.test(value)

export const isRankingVideoId = (value: unknown): value is string =>
	typeof value === "string" && VIDEO_ID.test(value)

const UNISON_KEY: Record<SyncKind, SourceKey> = {
	syllable: "unison-richsynced",
	word: "unison-wordsynced",
	line: "unison-synced",
	unsynced: "unison-plain",
}

export const unisonSourceKey = (sync: SyncKind): SourceKey => UNISON_KEY[sync]

const RICH: readonly SyncKind[] = ["syllable", "word"]
const LINE: readonly SyncKind[] = ["line"]
const PLAIN: readonly SyncKind[] = ["unsynced"]

/** The sync types each source key can serve. A claim outside its key's types is not that provider. */
const SOURCE_SYNC: Record<SourceKey, readonly SyncKind[]> = {
	"bLyrics-richsynced": RICH,
	"unison-richsynced": RICH,
	"spicy-richsynced": RICH,
	"binimum-richsynced": RICH,
	"unison-wordsynced": ["word"],
	"portato-richsynced": RICH,
	"bLyrics-synced": LINE,
	"unison-synced": LINE,
	"spicy-synced": LINE,
	"yt-captions": LINE,
	"binimum-synced": LINE,
	"lrclib-synced": LINE,
	"legato-synced": LINE,
	"yt-lyrics": PLAIN,
	"unison-plain": PLAIN,
	"lrclib-plain": PLAIN,
}

export const providerServesSync = (provider: string, sync: string): boolean =>
	isSourceKey(provider) && (SOURCE_SYNC[provider] as readonly string[]).includes(sync)

export function priors(): Record<string, number> {
	return { ...config.providerRanking.priors }
}

export function priorOf(provider: string): number {
	const table = config.providerRanking.priors as Record<string, number>
	return table[provider] ?? 0
}

/** z for the vote term's score bounds: about 95% two-sided. */
const SCORE_BOUND_Z = 1.96

/**
 * Wilson score bounds on an effective score in [-1, 1], from the share of upvotes it implies over
 * `votes` (effective) votes. Without votes nothing is known, so the bounds are the whole range.
 */
export function scoreBounds(
	effectiveScore: number,
	votes: number
): { lower: number; upper: number } {
	const n = Number.isFinite(votes) ? Math.max(0, votes) : 0
	if (n === 0) return { lower: -1, upper: 1 }
	const score = Number.isFinite(effectiveScore) ? Math.max(-1, Math.min(1, effectiveScore)) : 0
	const p = (score + 1) / 2
	const z2 = SCORE_BOUND_Z * SCORE_BOUND_Z
	const centre = p + z2 / (2 * n)
	const margin = SCORE_BOUND_Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))
	const denominator = 1 + z2 / n
	return {
		lower: (2 * (centre - margin)) / denominator - 1,
		upper: (2 * (centre + margin)) / denominator - 1,
	}
}

/**
 * How far votes move a candidate from its prior: w · (max(0, lower) + min(0, upper)) on the 95% Wilson
 * bounds. Votes count only once they are clearly positive (the lower bound is above 0) or clearly
 * negative (the upper bound is below 0), and never by more than w either way, so a source shown for
 * longer does not outrank a better one just by collecting more votes. 0 without votes, so an unvoted
 * song ranks by its priors alone.
 */
export function voteScore(effectiveScore: number, effectiveVotes: number): number {
	if (!(effectiveVotes > 0)) return 0
	const { lower, upper } = scoreBounds(effectiveScore, effectiveVotes)
	return config.providerRanking.w * (Math.max(0, lower) + Math.min(0, upper))
}

export interface ScoredCandidate {
	effectiveScore: number
	voteCount: number
	/** Kish effective sample size of the counted votes, which the vote term uses. */
	effectiveVotes: number
	upvotes: number
	downvotes: number
	standingUp: number
	confidence: Confidence
}

/**
 * The score fields of a candidate. Proven matches PROVEN_EXPR_JOINED, which picks Unison's own primary:
 * enough standing upvotes and a positive score, or a committee seal (Unison lyrics only).
 */
export function scoreParts(
	c: ScoredCandidate,
	sealed = false
): {
	voteScore: number
	effectiveScore: number
	voteCount: number
	effectiveVotes: number
	upvotes: number
	downvotes: number
	confidence: Confidence
	proven: boolean
} {
	return {
		voteScore: voteScore(c.effectiveScore, c.effectiveVotes),
		effectiveScore: c.effectiveScore,
		voteCount: c.voteCount,
		effectiveVotes: c.effectiveVotes,
		upvotes: c.upvotes,
		downvotes: c.downvotes,
		confidence: c.confidence,
		proven:
			sealed ||
			(c.standingUp >= config.ranking.primarySlot.minStandingUpvotes && c.effectiveScore > 0),
	}
}

export function entryRank(providers: readonly string[], c: ScoredCandidate): number {
	const prior = providers.length > 0 ? Math.max(...providers.map(priorOf)) : 0
	return prior + voteScore(c.effectiveScore, c.effectiveVotes)
}

/**
 * A Unison lyric ranks at its sync type's source key prior plus its votes, like any entry. A seal adds
 * providerRanking.sealBonus on the prior scale, not the +1.5 RANKING_EXPR gives it among Unison's own
 * lyrics: the extension's priority list ignores seals, so a bonus under one prior step keeps the
 * unvoted order as it is today.
 */
export function unisonRank(sync: SyncKind, sealed: boolean, c: ScoredCandidate): number {
	const sealBonus = sealed ? config.providerRanking.sealBonus : 0
	return priorOf(unisonSourceKey(sync)) + sealBonus + voteScore(c.effectiveScore, c.effectiveVotes)
}
