import { config } from "@/config"
import { HIDE_PENALTY_PREDICATE, RIVAL_DOWNVOTE_EXPR } from "@/db/predicates"
import { updateReputations } from "@/db/reputation"
import {
	calculateScore,
	countedProviders,
	recalculateScore,
	recomputeAllScores,
	updateScores,
} from "@/jobs/score-updater"
import type { Env } from "@/types"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/db/lyrics", () => ({
	invalidateCacheForLyric: vi.fn(() => Promise.resolve()),
	refreshCacheForLyric: vi.fn(() => Promise.resolve()),
}))

interface MockDBResult {
	db: Env["DB"]
	calls: { sql: string; params: unknown[] }[]
	transactionCount: number
}

function createMockDB(queue: unknown[]): MockDBResult {
	const calls: { sql: string; params: unknown[] }[] = []
	const state = { transactionCount: 0 }
	const db = {
		prepare(sql: string) {
			let params: unknown[] = []
			return {
				bind(...args: unknown[]) {
					params = args
					return this
				},
				async first<T>(): Promise<T | null> {
					calls.push({ sql, params })
					return (queue.shift() as T) ?? null
				},
				async all<T>(): Promise<{ results: T[] }> {
					calls.push({ sql, params })
					return { results: (queue.shift() as T[]) ?? [] }
				},
				async run(): Promise<void> {
					calls.push({ sql, params })
				},
			}
		},
		async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
			state.transactionCount++
			return fn(db)
		},
	}
	return {
		db: db as unknown as Env["DB"],
		calls,
		get transactionCount() {
			return state.transactionCount
		},
	}
}

const locked = [{ id: 1 }, { locked: true }]

describe("calculateScore", () => {
	it("returns correct weighted score for equal reputation votes", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.3, is_self_vote: 0 },
			{ vote: -1, reputation: 1.0, avg_vote: -0.2, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.effective_score).toBeCloseTo(0.333, 2)
		expect(result.vote_count).toBe(3)
	})

	it("counts effective votes as (Σw)² / Σw², leaving out votes that carry no weight", () => {
		const votes = [
			{ vote: 1, reputation: 5.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			// Below the reputation floor, and a self vote: in vote_count, not in the effective count.
			{ vote: 1, reputation: 0.1, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 1 },
		]

		const result = calculateScore(1, votes)

		expect(result.vote_count).toBe(7)
		expect(result.effective_votes).toBeCloseTo(81 / 29, 12)
		expect(calculateScore(1, []).effective_votes).toBe(0)
	})

	it("weights votes by user reputation", () => {
		const votes = [
			{ vote: 1, reputation: 2.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: -1, reputation: 0.5, avg_vote: 0.3, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		// (1 * 2.0 + -1 * 0.5) / (2.0 + 0.5) = 1.5 / 2.5 = 0.6
		expect(result.effective_score).toBeCloseTo(0.6, 2)
	})

	it("gives self-votes zero weight in effective_score", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: 0.3, is_self_vote: 0 },
			{ vote: -1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 1 },
		]

		const result = calculateScore(1, votes)

		// self downvote is ignored: (1 * 1.0) / 1.0 = 1.0
		expect(result.effective_score).toBe(1)
		expect(result.vote_count).toBe(2)
	})

	it("regression: a lone self-vote yields zero effective_score, not a bootstrapped 1.0", () => {
		const votes = [{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 1 }]

		const result = calculateScore(1, votes)

		expect(result.effective_score).toBe(0)
		expect(result.vote_count).toBe(1)
	})

	it("a self-vote does not contribute to the diversity bonus", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: -0.5, is_self_vote: 1 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.diversity_bonus).toBe(0)
	})

	it("detects diversity bonus when both harsh and generous raters upvote", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: -0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.diversity_bonus).toBe(1)
	})

	it("no diversity bonus when only one type of rater upvotes", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.3, is_self_vote: 0 },
			{ vote: -1, reputation: 1.0, avg_vote: -0.2, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.diversity_bonus).toBe(0)
	})

	it("returns low confidence for fewer than 3 votes", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: -0.5, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.confidence).toBe("low")
	})

	it("returns medium confidence for 3+ votes without diversity", () => {
		const votes = Array.from({ length: 3 }, () => ({
			vote: 1,
			reputation: 1.0,
			avg_vote: 0.5,
			is_self_vote: 0,
		}))

		const result = calculateScore(1, votes)

		expect(result.confidence).toBe("medium")
	})

	it("returns high confidence for 3+ votes with diversity", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: -0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.3, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.confidence).toBe("high")
	})

	it("handles empty votes array", () => {
		const result = calculateScore(1, [])

		expect(result.effective_score).toBe(0)
		expect(result.vote_count).toBe(0)
		expect(result.confidence).toBe("low")
	})

	it("handles all downvotes", () => {
		const votes = [
			{ vote: -1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: -1, reputation: 1.0, avg_vote: -0.2, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.effective_score).toBe(-1)
		expect(result.diversity_bonus).toBe(0)
	})

	it("handles mixed high and low reputation users", () => {
		const votes = [
			{ vote: 1, reputation: 2.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: -1, reputation: 0.6, avg_vote: 0.3, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		// (1 * 2.0 + -1 * 0.6) / (2.0 + 0.6) = 1.4 / 2.6 = 0.5385
		expect(result.effective_score).toBeCloseTo(0.538, 2)
	})

	it("excludes votes below the weight floor from effective_score", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: -1, reputation: 0.4, avg_vote: -0.2, is_self_vote: 0 },
			{ vote: -1, reputation: 0.3, avg_vote: -0.1, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.effective_score).toBeCloseTo(1.0, 2)
	})

	it("keeps vote_count honest when votes are below the weight floor", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: -1, reputation: 0.4, avg_vote: -0.2, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.vote_count).toBe(2)
	})

	it("includes votes exactly at the weight floor", () => {
		const votes = [{ vote: 1, reputation: 0.5, avg_vote: 0.0, is_self_vote: 0 }]

		const result = calculateScore(1, votes)

		expect(result.effective_score).toBeCloseTo(1.0, 2)
	})

	it("filters sub-floor self-votes by raw reputation, not by post-discount weight", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: -1, reputation: 0.4, avg_vote: 0.0, is_self_vote: 1 },
		]

		const result = calculateScore(1, votes)

		expect(result.effective_score).toBeCloseTo(1.0, 2)
		expect(result.vote_count).toBe(2)
	})
})

describe("countedProviders", () => {
	const claim = (provider: string, reputation = 1) => ({ provider, reputation })

	it("regression: one counted vote does not list its key, two do", () => {
		expect(countedProviders([claim("bLyrics-richsynced")], "syllable")).toEqual([])
		expect(
			countedProviders([claim("bLyrics-richsynced"), claim("bLyrics-richsynced")], "syllable")
		).toEqual(["bLyrics-richsynced"])
	})

	it("regression: a vote below the weight floor backs no claim", () => {
		const floor = config.reputation.voteWeightFloor
		expect(
			countedProviders([claim("spicy-synced"), claim("spicy-synced", floor / 2)], "line")
		).toEqual([])
	})

	it("never lists a Unison key or a key that cannot serve the sync type", () => {
		const votes = [claim("unison-richsynced"), claim("unison-richsynced")]
		expect(countedProviders(votes, "syllable")).toEqual([])
		expect(countedProviders([claim("lrclib-plain"), claim("lrclib-plain")], "line")).toEqual([])
	})
})

describe("confidence score floor", () => {
	it("returns low confidence when score is below the floor despite enough votes", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.3, is_self_vote: 0 },
			{ vote: -1, reputation: 1.0, avg_vote: -0.2, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.effective_score).toBeCloseTo(0.333, 2)
		expect(result.effective_score).toBeLessThan(config.reputation.minScoreForConfidence)
		expect(result.confidence).toBe("low")
	})

	it("does not award high confidence when diverse raters agree but score is below the floor", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: -0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: -1, reputation: 2.0, avg_vote: 0.0, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.diversity_bonus).toBe(1)
		expect(result.effective_score).toBeLessThan(config.reputation.minScoreForConfidence)
		expect(result.confidence).toBe("low")
	})

	it("awards medium confidence at exactly the score floor", () => {
		const votes = [
			{ vote: 1, reputation: 2.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.3, is_self_vote: 0 },
			{ vote: -1, reputation: 1.0, avg_vote: -0.2, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.effective_score).toBeCloseTo(config.reputation.minScoreForConfidence, 5)
		expect(result.confidence).toBe("medium")
	})

	it("still awards high confidence for a strong, diverse, well-voted row", () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: -0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.3, is_self_vote: 0 },
		]

		const result = calculateScore(1, votes)

		expect(result.effective_score).toBeGreaterThanOrEqual(config.reputation.minScoreForConfidence)
		expect(result.confidence).toBe("high")
	})
})

describe("loyal-only lyrics", () => {
	const diverse = [
		{ vote: 1, reputation: 1.0, avg_vote: -0.5, is_self_vote: 0 },
		{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
		{ vote: 1, reputation: 1.0, avg_vote: 0.3, is_self_vote: 0 },
	]

	it("forces low confidence when every independent upvote is missing", () => {
		const result = calculateScore(1, diverse, true)

		expect(result.confidence).toBe("low")
	})

	it("keeps effective_score, vote_count and diversity unchanged", () => {
		const loyal = calculateScore(1, diverse, true)
		const open = calculateScore(1, diverse)

		expect(loyal.effective_score).toBe(open.effective_score)
		expect(loyal.vote_count).toBe(open.vote_count)
		expect(loyal.diversity_bonus).toBe(open.diversity_bonus)
		expect(open.confidence).toBe("high")
	})

	it("defaults to not loyal-only", () => {
		expect(calculateScore(1, diverse).confidence).toBe(calculateScore(1, diverse, false).confidence)
	})
})

describe("recalculateScore loyal_only", () => {
	const votes = [
		{ vote: 1, reputation: 1.0, avg_vote: 0.5, is_self_vote: 0 },
		{ vote: 1, reputation: 1.0, avg_vote: 0.3, is_self_vote: 0 },
		{ vote: 1, reputation: 1.0, avg_vote: 0.2, is_self_vote: 0 },
	]

	it("writes loyal_only and low confidence for a loyal-only lyric", async () => {
		const { db, calls } = createMockDB([
			...locked,
			{ video_id: "v1", submitter_id: null, loyal_only: true },
			votes,
		])
		await recalculateScore({ DB: db } as unknown as Env, 1)

		const update = calls.find((c) => /loyal_only\s*=\s*\?/.test(c.sql))
		expect(update?.sql).toMatch(/loyal_only\s*=\s*\?/)
		expect(update?.params).toContain(true)
		expect(update?.params).toContain("low")
	})

	it("writes loyal_only false for an open lyric", async () => {
		const { db, calls } = createMockDB([
			...locked,
			{ video_id: "v1", submitter_id: null, loyal_only: false },
			votes,
		])
		await recalculateScore({ DB: db } as unknown as Env, 1)

		const update = calls.find((c) => /loyal_only\s*=\s*\?/.test(c.sql))
		expect(update?.params).toContain(false)
		expect(update?.params).toContain("medium")
	})
})

describe("soft-delete handling", () => {
	it("recalculateScore early-returns when the row is deleted (no score write)", async () => {
		const { db, calls } = createMockDB([null])
		const env = { DB: db } as unknown as Env

		await recalculateScore(env, 1)

		expect(calls).toHaveLength(1)
		expect(calls[0].sql).toMatch(/deleted_at\s+IS\s+NULL/i)
	})

	it("recalculateScore early-returns when the row does not exist", async () => {
		const { db, calls } = createMockDB([null])
		const env = { DB: db } as unknown as Env

		await recalculateScore(env, 999)

		expect(calls).toHaveLength(1)
	})

	it("staleLyrics query filters deleted rows in both UNION branches", async () => {
		const { db, calls } = createMockDB([null, null, []])
		const env = { DB: db } as unknown as Env

		await updateScores(env)

		const staleSql = calls.find(
			(c) => c.sql.includes("staleLyrics") || c.sql.includes("score_updated_at IS NULL")
		)
		expect(staleSql).toBeDefined()
		const occurrences = (staleSql?.sql.match(/deleted_at\s+IS\s+NULL/gi) ?? []).length
		expect(occurrences).toBeGreaterThanOrEqual(2)
	})

	it("updateReputations query does NOT filter deleted rows (load-bearing)", async () => {
		const { db, calls } = createMockDB([null])
		const env = { DB: db } as unknown as Env

		await updateReputations(env)

		expect(
			calls[0].sql.replaceAll(RIVAL_DOWNVOTE_EXPR, "").replace(HIDE_PENALTY_PREDICATE, "")
		).not.toMatch(/deleted_at/i)
	})
})

describe("updateScores pipeline order", () => {
	it("runs avg_vote, then standing, then updateReputations, then safety-net, then the hide penalty", async () => {
		const { db, calls } = createMockDB([[], []])
		const env = { DB: db } as unknown as Env

		await updateScores(env)

		const avgVoteIdx = calls.findIndex(
			(c) => c.sql.includes("UPDATE users") && c.sql.includes("avg_vote =")
		)
		const standingIdx = calls.findIndex((c) => c.sql.includes("UPDATE users SET standing_at"))
		const reputationIdx = calls.findIndex((c) => c.sql.includes("WITH consensus AS"))
		const safetyNetIdx = calls.findIndex(
			(c) => c.sql.includes("SELECT") && c.sql.includes("id AS lyrics_id")
		)
		const penaltyIdx = calls.findIndex((c) => c.sql.includes("ce.kind = 'penalized'"))

		expect(avgVoteIdx).toBeGreaterThanOrEqual(0)
		expect(standingIdx).toBeGreaterThan(avgVoteIdx)
		expect(reputationIdx).toBeGreaterThan(standingIdx)
		expect(safetyNetIdx).toBeGreaterThan(reputationIdx)
		expect(penaltyIdx).toBeGreaterThan(safetyNetIdx)
	})
})

describe("reputation bounds", () => {
	it("config has correct reputation bounds", () => {
		expect(config.reputation.min).toBe(0.0)
		expect(config.reputation.max).toBe(2.0)
		expect(config.reputation.default).toBe(1.0)
	})

	it("config has correct self-vote weight", () => {
		expect(config.reputation.selfVoteWeight).toBe(0)
	})

	it("config has correct minimum votes for confidence", () => {
		expect(config.reputation.minVotesForConfidence).toBe(3)
	})

	it("config has correct consensus delta", () => {
		expect(config.reputation.consensusDelta).toBe(0.1)
	})
})

describe("recalculateScore vote-count resync", () => {
	it("recomputes upvotes and downvotes from the votes rows so they cannot drift", async () => {
		const votes = [
			{ vote: 1, reputation: 1.0, avg_vote: 0.2, is_self_vote: 0 },
			{ vote: 1, reputation: 1.0, avg_vote: 0.3, is_self_vote: 0 },
			{ vote: -1, reputation: 1.0, avg_vote: -0.1, is_self_vote: 0 },
		]
		const { db, calls } = createMockDB([...locked, { video_id: "v1" }, votes])
		const env = { DB: db } as unknown as Env

		await recalculateScore(env, 1)

		const update = calls.find(
			(c) => c.sql.includes("UPDATE lyrics") && /upvotes\s*=\s*\?/.test(c.sql)
		)
		expect(update).toBeDefined()
		expect(update?.sql).toMatch(/downvotes\s*=\s*\?/)
		// bind order: effective_score, vote_count, effective_votes, upvotes, downvotes, ...
		expect(update?.params[2]).toBeCloseTo(3, 12)
		expect(update?.params[3]).toBe(2)
		expect(update?.params[4]).toBe(1)
	})

	it("zeroes upvotes and downvotes when a row has no votes", async () => {
		const { db, calls } = createMockDB([...locked, { video_id: "v1" }, []])
		const env = { DB: db } as unknown as Env

		await recalculateScore(env, 1)

		const update = calls.find(
			(c) => c.sql.includes("UPDATE lyrics") && /upvotes\s*=\s*\?/.test(c.sql)
		)
		expect(update?.params[2]).toBe(0)
		expect(update?.params[3]).toBe(0)
		expect(update?.params[4]).toBe(0)
	})
})

describe("recomputeAllScores", () => {
	it("recalculates every live lyric that has votes", async () => {
		const { db, calls } = createMockDB([
			[{ lyrics_id: 1 }, { lyrics_id: 2 }],
			{ id: 1 },
			{ video_id: "v1" },
			[{ vote: 1, reputation: 1.0, avg_vote: 0.2, is_self_vote: 0 }],
			null, // served snapshot before
			[], // vote hide flips
			null, // served snapshot after
			{ stale: false },
			null,
			{ id: 2 },
			{ video_id: "v2" },
			[{ vote: -1, reputation: 1.0, avg_vote: -0.1, is_self_vote: 0 }],
		])
		const env = { DB: db } as unknown as Env

		const result = await recomputeAllScores(env)

		expect(result.updated).toBe(2)
		const updates = calls.filter(
			(c) => c.sql.includes("UPDATE lyrics") && /effective_score\s*=\s*\?/.test(c.sql)
		)
		expect(updates).toHaveLength(2)
	})

	it("only scans live, voted rows", async () => {
		const { db, calls } = createMockDB([[]])
		const env = { DB: db } as unknown as Env

		const result = await recomputeAllScores(env)

		expect(result.updated).toBe(0)
		expect(calls[0].sql).toMatch(/deleted_at\s+IS\s+NULL/i)
		expect(calls[0].sql).toMatch(/vote_count\s*>\s*0/i)
	})

	it("skips the UPDATE for a row that was deleted after selection", async () => {
		const { db, calls } = createMockDB([[{ lyrics_id: 1 }], null])
		const env = { DB: db } as unknown as Env

		await recomputeAllScores(env)

		const updates = calls.filter(
			(c) => c.sql.includes("UPDATE lyrics") && /effective_score\s*=\s*\?/.test(c.sql)
		)
		expect(updates).toHaveLength(0)
	})
})
