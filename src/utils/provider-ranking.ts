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

export function voteScore(effectiveScore: number, voteCount: number): number {
	if (voteCount <= 0) return 0
	return config.providerRanking.w * effectiveScore * Math.log(voteCount + 2)
}

export interface ScoredCandidate {
	effectiveScore: number
	voteCount: number
	upvotes: number
	downvotes: number
	standingUp: number
	confidence: Confidence
}

export function scoreParts(c: ScoredCandidate): {
	voteScore: number
	effectiveScore: number
	voteCount: number
	upvotes: number
	downvotes: number
	confidence: Confidence
	proven: boolean
} {
	return {
		voteScore: voteScore(c.effectiveScore, c.voteCount),
		effectiveScore: c.effectiveScore,
		voteCount: c.voteCount,
		upvotes: c.upvotes,
		downvotes: c.downvotes,
		confidence: c.confidence,
		proven: c.standingUp >= 1 && c.effectiveScore > 0,
	}
}

export function entryRank(providers: readonly string[], c: ScoredCandidate): number {
	const prior = providers.length > 0 ? Math.max(...providers.map(priorOf)) : 0
	return prior + voteScore(c.effectiveScore, c.voteCount)
}

export function unisonRank(sync: SyncKind, sealed: boolean, c: ScoredCandidate): number {
	const sealBonus = sealed ? config.gamification.boost.rankingBonus : 0
	return priorOf(unisonSourceKey(sync)) + sealBonus + voteScore(c.effectiveScore, c.voteCount)
}
