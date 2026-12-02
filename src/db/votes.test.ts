import { recalculateScore } from "@/jobs/score-updater"
import type { Env } from "@/types"
import { afterEach, describe, expect, it, vi } from "vitest"
import { castVote, removeVote } from "./votes"

// Mock fire-and-forget side effects so they don't run in tests.
vi.mock("@/jobs/score-updater", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/jobs/score-updater")>()),
	recalculateScore: vi.fn(() => Promise.resolve(true)),
}))
vi.mock("./users", () => ({
	updateUserAvgVote: vi.fn(() => Promise.resolve()),
}))

// -- Mocks -----------------------------------------------------------------

interface DBStep {
	sql: string
	params: unknown[]
}

class MockPreparedStatement {
	constructor(
		readonly sql: string,
		private readonly db: MockDB
	) {}
	private params: unknown[] = []

	bind(...args: unknown[]): MockPreparedStatement {
		this.params = args
		return this
	}

	async first<T>(): Promise<T | null> {
		this.db.calls.push({ sql: this.sql, params: this.params })
		const next = this.db.queue.shift()
		return (next as T) ?? null
	}

	async all<T>(): Promise<{ results: T[] }> {
		this.db.calls.push({ sql: this.sql, params: this.params })
		const next = this.db.queue.shift()
		return { results: (next as T[]) ?? [] }
	}

	async run(): Promise<void> {
		this.db.calls.push({ sql: this.sql, params: this.params })
	}

	getSql(): string {
		return this.sql
	}
	getParams(): unknown[] {
		return this.params
	}
}

interface MockDB {
	calls: DBStep[]
	queue: unknown[]
	prepare(sql: string): MockPreparedStatement
	transaction<T>(fn: (tx: MockDB) => Promise<T>): Promise<T>
	batch(stmts: MockPreparedStatement[]): Promise<void>
}

function createMockDB(queue: unknown[] = []): MockDB {
	const calls: DBStep[] = []
	const db: MockDB = {
		calls,
		queue,
		prepare(sql: string) {
			return new MockPreparedStatement(sql, db)
		},
		async transaction<T>(fn: (tx: MockDB) => Promise<T>): Promise<T> {
			return fn(db)
		},
		async batch(stmts: MockPreparedStatement[]) {
			for (const stmt of stmts) {
				calls.push({ sql: stmt.getSql(), params: stmt.getParams() })
			}
		},
	}
	return db
}

interface MockCache {
	deleteCalls: string[]
	dirty: string[]
	get(key: string): Promise<string | null>
	put(): Promise<void>
	delete(key: string): Promise<void>
	sAdd(key: string, members: readonly string[]): Promise<void>
}

function createMockCache(): MockCache {
	const deleteCalls: string[] = []
	const dirty: string[] = []
	return {
		deleteCalls,
		dirty,
		async get() {
			return null
		},
		async put() {},
		async delete(key: string) {
			deleteCalls.push(key)
		},
		async sAdd(_key: string, members: readonly string[]) {
			dirty.push(...members)
		},
	}
}

function createEnv(db: MockDB, cache: MockCache): Env {
	return {
		DB: db as unknown as Env["DB"],
		CACHE: cache as unknown as Env["CACHE"],
		RATE_LIMITER: {} as Env["RATE_LIMITER"],
		READ_RATE_LIMITER: {} as Env["READ_RATE_LIMITER"],
		CACHE_TTL_SECONDS: "300",
		DUMPS_ENABLED: false,
		DUMP_PUBLIC_BASE_URL: "",
		DUMP_DATABASE_URL: null,
		B2: null,
		CDN: null,
	}
}

afterEach(() => {
	vi.clearAllMocks()
})

const VOTER = {
	now: 1_800_000_000,
	created_at: 1_700_000_000,
	exempt: false,
	spent: false,
	spent_counts_at: null,
}

// -- Tests -----------------------------------------------------------------

describe("castVote", () => {
	it("leaves the push to the score recalc when the vote moved something served", async () => {
		vi.mocked(recalculateScore).mockResolvedValueOnce(true)
		const cache = createMockCache()
		const db = createMockDB([
			{ submitter_id: 99, video_id: "vidABC" }, // SELECT submitter_id, video_id
			null, // SELECT existing vote (none)
			{ written: 1 },
			VOTER,
			null, // release time (not held)
			{ gen: "1" },
		])
		const env = createEnv(db, cache)

		const result = await castVote(env, 1, 42, 1)

		expect(result.success).toBe(true)
		expect(recalculateScore).toHaveBeenCalledWith(env, 1, { marked: "1" })
		expect(cache.deleteCalls).toEqual([])
		expect(cache.dirty).toEqual([])
	})

	it("drops Unison's own copies but pushes nothing when the vote moved nothing served", async () => {
		vi.mocked(recalculateScore).mockResolvedValueOnce(false)
		const cache = createMockCache()
		const db = createMockDB([
			{ submitter_id: 99, video_id: "vidABC" }, // SELECT submitter_id, video_id
			null, // SELECT existing vote (none)
			{ written: 1 },
			VOTER,
			null, // release time (not held)
			{ gen: "1" },
			[{ video_id: "vidABC" }], // dropCacheForLyric fan-out
		])
		const env = createEnv(db, cache)

		const result = await castVote(env, 1, 42, 1)

		expect(result.success).toBe(true)
		expect(cache.deleteCalls).toEqual(["r:vidABC", "v:vidABC"])
		expect(cache.dirty).toEqual([])
	})

	it("refreshes the caches when changing a vote and the recalc fails", async () => {
		vi.mocked(recalculateScore).mockRejectedValueOnce(new Error("db down"))
		const cache = createMockCache()
		const db = createMockDB([
			{ submitter_id: 99, video_id: "vidXYZ" }, // SELECT lyrics row
			{ vote: 1 }, // SELECT existing vote (was upvote)
			{ written: 1 },
			VOTER,
			null, // downvote budget slot (none used)
			null, // release time (not held)
			{ gen: "1" },
			[{ video_id: "vidXYZ" }], // refreshCacheForLyric fan-out
		])
		const env = createEnv(db, cache)

		const result = await castVote(env, 1, 42, -1)

		expect(result.success).toBe(true)
		expect(cache.deleteCalls).toEqual(["r:vidXYZ", "v:vidXYZ"])
		expect(cache.dirty).toEqual(["vidXYZ"])
	})

	it("does NOT invalidate cache when the vote is a duplicate (no DB change)", async () => {
		const cache = createMockCache()
		const db = createMockDB([
			{ submitter_id: 99, video_id: "vid" },
			{ vote: 1 }, // existing vote already matches
		])
		const env = createEnv(db, cache)

		const result = await castVote(env, 1, 42, 1)

		expect(result.success).toBe(false)
		expect(result.message).toBe("Already voted")
		expect(cache.deleteCalls).toEqual([])
	})

	it("flags self-vote when submitter_id matches voter (regression check)", async () => {
		const cache = createMockCache()
		const db = createMockDB([
			{ submitter_id: 42, video_id: "vid" }, // submitter == voter
			null,
			{ written: 1 },
		])
		const env = createEnv(db, cache)

		await castVote(env, 1, 42, 1)

		// Find the INSERT INTO votes call and check is_self_vote (4th param) is 1
		const insertCall = db.calls.find((c) => c.sql.includes("INSERT INTO votes"))
		expect(insertCall).toBeDefined()
		expect(insertCall?.params[3]).toBe(1)
	})

	it("does not flag self-vote when submitter differs from voter", async () => {
		const cache = createMockCache()
		const db = createMockDB([
			{ submitter_id: 99, video_id: "vid" }, // different submitter
			null,
			{ written: 1 },
		])
		const env = createEnv(db, cache)

		await castVote(env, 1, 42, 1)

		const insertCall = db.calls.find((c) => c.sql.includes("INSERT INTO votes"))
		expect(insertCall?.params[3]).toBe(0)
	})

	it("fetches submitter_id and deleted_at in a single round-trip", async () => {
		const cache = createMockCache()
		const db = createMockDB([{ submitter_id: 1, deleted_at: null }, null, { written: 1 }])
		const env = createEnv(db, cache)

		await castVote(env, 1, 42, 1)

		const lookup = db.calls[0]
		expect(lookup.sql).toContain("submitter_id")
		expect(lookup.sql).toContain("deleted_at")
		expect(lookup.sql).toContain("FROM lyrics")
	})
})

describe("removeVote", () => {
	it("refreshes the caches after removing a vote when the recalc fails", async () => {
		vi.mocked(recalculateScore).mockRejectedValueOnce(new Error("db down"))
		const cache = createMockCache()
		const db = createMockDB([
			{ vote: 1, video_id: "vidREM" }, // SELECT vote + joined video_id
			{ written: 1 },
			{ gen: "1" },
			[{ video_id: "vidREM" }], // refreshCacheForLyric fan-out
		])
		const env = createEnv(db, cache)

		const result = await removeVote(env, 1, 42)

		expect(result.success).toBe(true)
		expect(cache.dirty).toEqual(["vidREM"])
	})

	it("does NOT invalidate cache when there's nothing to remove", async () => {
		const cache = createMockCache()
		const db = createMockDB([null]) // no existing vote
		const env = createEnv(db, cache)

		const result = await removeVote(env, 1, 42)

		expect(result.success).toBe(false)
		expect(result.message).toBe("No vote to remove")
		expect(cache.deleteCalls).toEqual([])
	})

	it("joins votes with lyrics and fetches the existing vote", async () => {
		const cache = createMockCache()
		const db = createMockDB([{ vote: 1 }])
		const env = createEnv(db, cache)

		await removeVote(env, 1, 42)

		const sql = db.calls[0].sql
		expect(sql).toMatch(/JOIN\s+lyrics/i)
		expect(sql).toContain("v.vote")
	})

	it("leaves the vote counts to the recalculation", async () => {
		const cache = createMockCache()
		const db = createMockDB([{ vote: 1, video_id: "vid" }, { written: 1 }, { gen: "1" }])
		const env = createEnv(db, cache)

		await removeVote(env, 1, 42)

		const updates = db.calls.filter((c) => c.sql.includes("UPDATE lyrics"))
		expect(updates).toHaveLength(1)
		expect(updates[0].sql).toContain("score_gen = score_gen + 1")
		expect(updates[0].sql).not.toMatch(/\b(upvotes|downvotes|vote_count|score)\s*=/)
	})
})

describe("castVote on deleted lyrics", () => {
	it("refuses to vote on a soft-deleted row", async () => {
		const cache = createMockCache()
		const db = createMockDB([{ submitter_id: 5, video_id: "v1", deleted_at: 1700000000 }])
		const env = createEnv(db, cache)

		const result = await castVote(env, 1, 42, 1)

		expect(result).toEqual({
			success: false,
			message: "Lyrics no longer available",
			countsAt: null,
		})
		const updates = db.calls.filter((c) => c.sql.includes("UPDATE lyrics"))
		expect(updates).toHaveLength(0)
	})
})
