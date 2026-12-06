import { config } from "@/config"
import { describe, expect, it } from "vitest"
import {
	SOURCE_KEYS,
	SYNC_KINDS,
	entryRank,
	isFingerprint,
	priorOf,
	providerServesSync,
	scoreBounds,
	scoreParts,
	unisonRank,
	voteScore,
} from "./provider-ranking"

const unvoted = {
	effectiveScore: 0,
	voteCount: 0,
	effectiveVotes: 0,
	upvotes: 0,
	downvotes: 0,
	standingUp: 0,
	confidence: "low" as const,
}

describe("provider ranking", () => {
	it("seeds every prior from today's default order, 1 - index / 15", () => {
		SOURCE_KEYS.forEach((key, index) => {
			expect(priorOf(key)).toBeCloseTo(1 - index / 15, 12)
		})
	})

	it("ranks an unvoted entry at its best provider's prior, so the default order holds", () => {
		expect(entryRank(["lrclib-synced", "spicy-richsynced"], unvoted)).toBe(
			priorOf("spicy-richsynced")
		)
		expect(voteScore(0.9, 0)).toBe(0)
	})

	it("adds w · (max(0, lower) + min(0, upper)) on the 95% Wilson bounds over effective votes", () => {
		// 10 unanimous upvotes: p = 1, n = 10, z = 1.96; lower = 2 · 10 / (10 + z²) − 1.
		const z2 = 1.96 * 1.96
		const lower = (2 * 10) / (10 + z2) - 1
		const voted = { ...unvoted, effectiveScore: 1, voteCount: 10, effectiveVotes: 10, upvotes: 10 }
		expect(entryRank(["lrclib-synced"], voted)).toBeCloseTo(
			priorOf("lrclib-synced") + 2 * lower,
			12
		)
		expect(voteScore(-1, 10)).toBeCloseTo(-2 * lower, 12)
	})

	it("counts votes only once they are clearly positive or negative", () => {
		expect(voteScore(1, 2)).toBe(0)
		expect(voteScore(-1, 2)).toBe(0)
		expect(voteScore(0.2, 10)).toBe(0)
		expect(voteScore(1, 5)).toBeGreaterThan(0)
		expect(voteScore(-1, 5)).toBeLessThan(0)
	})

	it("caps the vote term at w either way", () => {
		expect(voteScore(1, 1e6)).toBeLessThanOrEqual(2)
		expect(voteScore(1, 1e6)).toBeGreaterThan(1.99)
		expect(voteScore(-1, 1e6)).toBeGreaterThanOrEqual(-2)
	})

	it("uses the effective vote count, not the raw one", () => {
		const heavy = { ...unvoted, effectiveScore: 1, voteCount: 5, effectiveVotes: 81 / 29 }
		const even = { ...heavy, effectiveVotes: 5 }
		expect(scoreParts(heavy).voteScore).toBeLessThan(scoreParts(even).voteScore)
	})

	it("bounds the score inside [-1, 1] and the whole range without votes", () => {
		expect(scoreBounds(0.5, 0)).toEqual({ lower: -1, upper: 1 })
		const { lower, upper } = scoreBounds(0.6, 20)
		expect(lower).toBeGreaterThan(-1)
		expect(lower).toBeLessThan(0.6)
		expect(upper).toBeGreaterThan(0.6)
		expect(upper).toBeLessThan(1)
		expect(voteScore(Number.NaN, Number.NaN)).toBe(0)
	})

	it("ranks the Unison primary by its sync type's source key plus the seal bonus", () => {
		expect(unisonRank("word", false, unvoted)).toBe(priorOf("unison-wordsynced"))
		expect(unisonRank("unsynced", true, unvoted)).toBeCloseTo(
			priorOf("unison-plain") + config.providerRanking.sealBonus,
			12
		)
	})

	it("regression: a seal never lifts an unvoted Unison lyric past the next source in today's order", () => {
		SOURCE_KEYS.forEach((key, index) => {
			if (!key.startsWith("unison-") || index === 0) return
			const sync = SYNC_KINDS.find((kind) => unisonRank(kind, false, unvoted) === priorOf(key))
			if (!sync) throw new Error(`no sync type ranks as ${key}`)
			expect(unisonRank(sync, true, unvoted)).toBeLessThan(priorOf(SOURCE_KEYS[index - 1]))
		})
	})

	it("proves a positive score with enough standing upvotes, or a seal", () => {
		const { minStandingUpvotes } = config.ranking.primarySlot
		const backed = { ...unvoted, effectiveScore: 1, standingUp: minStandingUpvotes }
		expect(scoreParts(backed).proven).toBe(true)
		expect(scoreParts({ ...backed, standingUp: minStandingUpvotes - 1 }).proven).toBe(false)
		expect(scoreParts({ ...unvoted, effectiveScore: 1 }).proven).toBe(false)
		expect(scoreParts({ ...unvoted, effectiveScore: -1, standingUp: 1 }).proven).toBe(false)
		expect(scoreParts(unvoted, true).proven).toBe(true)
	})

	it("accepts only blf1 fingerprints of 64 lowercase hex characters", () => {
		expect(isFingerprint(`blf1:${"a".repeat(64)}`)).toBe(true)
		expect(isFingerprint(`blf1:${"A".repeat(64)}`)).toBe(false)
		expect(isFingerprint(`blf2:${"a".repeat(64)}`)).toBe(false)
		expect(isFingerprint(`blf1:${"a".repeat(63)}`)).toBe(false)
	})

	it("accepts a provider only with a sync type its key can serve", () => {
		expect(providerServesSync("bLyrics-richsynced", "syllable")).toBe(true)
		expect(providerServesSync("spicy-richsynced", "word")).toBe(true)
		expect(providerServesSync("unison-wordsynced", "syllable")).toBe(false)
		expect(providerServesSync("yt-captions", "line")).toBe(true)
		expect(providerServesSync("lrclib-synced", "syllable")).toBe(false)
		expect(providerServesSync("yt-lyrics", "unsynced")).toBe(true)
		expect(providerServesSync("lrclib-plain", "line")).toBe(false)
		expect(providerServesSync("made-up-richsynced", "syllable")).toBe(false)
	})

	it("knows the sync types of every source key", () => {
		for (const key of SOURCE_KEYS) {
			expect(SYNC_KINDS.some((sync) => providerServesSync(key, sync))).toBe(true)
		}
	})
})
