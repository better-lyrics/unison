import { config } from "@/config"
import { afterEach, describe, expect, it, vi } from "vitest"

describe("config additions for abuse mitigation", () => {
	it("exposes autoHide.reputationPenalty", () => {
		expect(config.moderation.autoHide.reputationPenalty).toBe(0.2)
	})

	it("exposes reputation.voteWeightFloor", () => {
		expect(config.reputation.voteWeightFloor).toBe(0.5)
	})
})

describe("config.thresholdAudit", () => {
	it("is disabled-safe and carries a daily schedule and tolerance", () => {
		expect(typeof config.thresholdAudit.enabled).toBe("boolean")
		expect(config.thresholdAudit.schedule).toBe("0 9 * * *")
		expect(config.thresholdAudit.driftTolerance).toBe(0.1)
	})

	it("defines target/floor/ceil for every audited threshold", () => {
		const t = config.thresholdAudit.targets
		expect(t.minVotesForConfidence).toEqual({ targetFraction: 0.25, floor: 2, ceil: 10 })
		expect(t.autoHideMinVotes).toEqual({ targetFraction: 0.15, floor: 2, ceil: 10 })
		expect(t.reportsThreshold).toEqual({ targetFraction: 0.15, floor: 2, ceil: 10 })
	})
})

describe("config.translation", () => {
	it("carries a browser User-Agent for the lyrics_translate upstream", () => {
		expect(config.translation.userAgent).toContain("Mozilla/5.0")
		expect(config.translation.userAgent).toContain("Chrome/")
	})
})

describe("voteIntegrity", () => {
	const v = config.voteIntegrity

	it("keeps devotedShare above half so a key maps to at most one submitter", () => {
		expect(v.devotedShare).toBeGreaterThan(0.5)
		expect(v.devotedShare).toBeLessThanOrEqual(1)
	})

	it("needs more than one key for a ring and more than one vote for a serial key", () => {
		expect(v.ring.minKeys).toBeGreaterThan(1)
		expect(v.serialMinVotes).toBeGreaterThan(1)
	})

	it("gives a serial key a positive window to fit its votes in", () => {
		expect(v.serialWindowSec).toBeGreaterThan(0)
	})

	it("only ever lowers a ranking with the strike multipliers", () => {
		expect(v.multiplier.one).toBeLessThan(1)
		expect(v.multiplier.many).toBeLessThan(v.multiplier.one)
		expect(v.multiplier.many).toBeGreaterThan(0)
	})

	it("looks back far enough to see a whole ring window and a whole serial window", () => {
		expect(v.lookbackSec).toBeGreaterThanOrEqual(v.ring.windowSec + v.serialWindowSec)
	})

	it("needs a ring to beat a submitter's normal traffic, measured over many windows", () => {
		expect(v.ring.trafficFactor).toBeGreaterThan(1)
		expect(v.ring.baselineSec).toBeGreaterThanOrEqual(100 * v.ring.windowSec)
		expect(v.ring.baselineSec).toBeGreaterThan(v.lookbackSec + v.ring.windowSec)
	})

	it("penalises a repeat strike", () => {
		expect(v.repeatPenalty.reputation).toBeGreaterThan(0)
		expect(v.repeatPenalty.xp).toBeLessThan(0)
	})

	it("needs more than one upvote to call a key loyal to a submitter", () => {
		expect(v.loyalMinVotes).toBeGreaterThan(1)
		expect(Number.isInteger(v.loyalMinVotes)).toBe(true)
	})
})

describe("VOTE_INTEGRITY_OVERRIDES", () => {
	const boot = async (overrides: string) => {
		vi.stubEnv("VOTE_INTEGRITY_OVERRIDES", overrides)
		vi.resetModules()
		return (await import("@/config")).config
	}

	afterEach(() => {
		vi.unstubAllEnvs()
		vi.resetModules()
	})

	it("fails the boot on an unknown key or a wrong type", async () => {
		await expect(boot('{"voteIntegrity":{"cohort":{"minKeyz":1234}}}')).rejects.toThrow(
			"VOTE_INTEGRITY_OVERRIDES"
		)
		await expect(boot('{"voteIntegrity":{"cohort":{"minKeys":"1234"}}}')).rejects.toThrow(
			"VOTE_INTEGRITY_OVERRIDES"
		)
		await expect(boot('{"voteIntegrity":{"cohort":{"minKeys":12.5}}}')).rejects.toThrow(
			"VOTE_INTEGRITY_OVERRIDES"
		)
		await expect(boot('{"ranking":{"recencyWeight":1234}}')).rejects.toThrow(
			"VOTE_INTEGRITY_OVERRIDES"
		)
		await expect(boot("{not json")).rejects.toThrow("VOTE_INTEGRITY_OVERRIDES")
	})

	it("merges an override over the defaults and keeps the keys beside it", async () => {
		const loaded = await boot('{"voteIntegrity":{"cohort":{"minKeys":1234}}}')
		expect(loaded.voteIntegrity.cohort.minKeys).toBe(1234)
		expect(loaded.voteIntegrity.cohort.windowSec).toBe(config.voteIntegrity.cohort.windowSec)
		expect(loaded.voteIntegrity.clique).toEqual(config.voteIntegrity.clique)
	})

	it("takes fractional provider priors and w but keeps priorsVersion whole", async () => {
		const loaded = await boot(
			'{"providerRanking":{"w":0.8,"priors":{"bLyrics-richsynced":0.95,"lrclib-plain":0.1}}}'
		)
		expect(loaded.providerRanking.w).toBe(0.8)
		expect(loaded.providerRanking.priors["bLyrics-richsynced"]).toBe(0.95)
		expect(loaded.providerRanking.priors["unison-plain"]).toBe(1 / 15)
		await expect(boot('{"providerRanking":{"priorsVersion":1.5}}')).rejects.toThrow(
			"VOTE_INTEGRITY_OVERRIDES"
		)
	})
})
