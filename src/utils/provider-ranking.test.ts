import { describe, expect, it } from "vitest"
import {
	SOURCE_KEYS,
	entryRank,
	isFingerprint,
	priorOf,
	scoreParts,
	unisonRank,
	voteScore,
} from "./provider-ranking"

const unvoted = {
	effectiveScore: 0,
	voteCount: 0,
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

	it("adds w · effective score · ln(votes + 2)", () => {
		const voted = { ...unvoted, effectiveScore: -0.5, voteCount: 4, downvotes: 3, upvotes: 1 }
		expect(entryRank(["bLyrics-richsynced"], voted)).toBeCloseTo(1 - 0.5 * Math.log(6), 12)
	})

	it("ranks the Unison primary by its sync type's source key plus the seal bonus", () => {
		expect(unisonRank("word", false, unvoted)).toBe(priorOf("unison-wordsynced"))
		expect(unisonRank("unsynced", true, unvoted)).toBeCloseTo(priorOf("unison-plain") + 1.5, 12)
	})

	it("proves only a positive score with a standing upvote", () => {
		expect(scoreParts({ ...unvoted, effectiveScore: 1, standingUp: 1 }).proven).toBe(true)
		expect(scoreParts({ ...unvoted, effectiveScore: 1 }).proven).toBe(false)
		expect(scoreParts({ ...unvoted, effectiveScore: -1, standingUp: 1 }).proven).toBe(false)
	})

	it("accepts only blf1 fingerprints of 64 lowercase hex characters", () => {
		expect(isFingerprint(`blf1:${"a".repeat(64)}`)).toBe(true)
		expect(isFingerprint(`blf1:${"A".repeat(64)}`)).toBe(false)
		expect(isFingerprint(`blf2:${"a".repeat(64)}`)).toBe(false)
		expect(isFingerprint(`blf1:${"a".repeat(63)}`)).toBe(false)
	})
})
