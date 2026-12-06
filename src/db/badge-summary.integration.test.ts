import { readFileSync } from "node:fs"
import { D1Compat } from "@/infra/database"
import { wipeCouncilTables } from "@/test/integration-harness"
import type { Env } from "@/types"
import pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { getBadgeSummaries } from "./badge-summary"

const { Pool } = pg

const shouldRun = process.env.RUN_INTEGRATION === "1"
const describeIntegration = shouldRun ? describe : describe.skip

describeIntegration("badge summaries (integration)", () => {
	const url = process.env.INTEGRATION_DATABASE_URL ?? process.env.DATABASE_URL
	let pool: pg.Pool
	let env: Env
	let userSeq = 0

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
		(await pool.query(sql, params)).rows[0] as T

	beforeAll(async () => {
		if (!url) throw new Error("INTEGRATION_DATABASE_URL or DATABASE_URL is required")
		pool = new Pool({ connectionString: url })
		const schema = readFileSync(new URL("../../schema.sql", import.meta.url), "utf-8")
		await pool.query(schema)
		env = { DB: new D1Compat(pool) } as unknown as Env
	})

	afterAll(async () => {
		await pool.end()
	})

	async function wipe() {
		await pool.query("DELETE FROM boosts")
		await pool.query("DELETE FROM badge_awards")
		await pool.query("DELETE FROM committee_members")
		await pool.query("DELETE FROM contribution_events")
		await pool.query("DELETE FROM request_fulfillments")
		await pool.query("DELETE FROM lyrics_requests")
		await pool.query("DELETE FROM requested_songs")
		await pool.query("DELETE FROM votes")
		await pool.query("DELETE FROM reports")
		await pool.query("DELETE FROM lyrics")
		await pool.query("DELETE FROM discord_links")
		await wipeCouncilTables(pool)
		await pool.query("DELETE FROM supporters")
		await pool.query("DELETE FROM users")
		await pool.query("DELETE FROM public_keys")
	}

	async function newUser(): Promise<number> {
		userSeq++
		const keyId = userSeq.toString(16).padStart(64, "0")
		const row = await one<{ id: number }>("INSERT INTO users (key_id) VALUES ($1) RETURNING id", [
			keyId,
		])
		return row.id
	}

	async function award(userId: number, badgeKey: string, tier: number | null): Promise<void> {
		await pool.query("INSERT INTO badge_awards (user_id, badge_key, tier) VALUES ($1, $2, $3)", [
			userId,
			badgeKey,
			tier,
		])
	}

	beforeEach(wipe)

	it("counts every award and lets category order dominate the topBadge", async () => {
		const userId = await newUser()
		await award(userId, "verified-contributor", 2) // output (idx 1)
		await award(userId, "trailblazer", 3) // coverage (idx 3), higher tier
		await award(userId, "sharp-ear", 3) // curation (idx 4), higher tier
		await award(userId, "most-loved", null) // acclaim (idx 5)
		await award(userId, "committee", null) // special (idx 7)
		await award(userId, "community", null) // special, excluded from topBadge

		const summaries = await getBadgeSummaries(env, [userId])
		const summary = summaries.get(userId)

		expect(summary?.badgeCount).toBe(6)
		expect(summary?.topBadge).toEqual({
			key: "verified-contributor",
			name: "Verified Contributor",
			tier: 2,
		})
	})

	it("breaks ties inside a category by award tier descending", async () => {
		const userId = await newUser()
		await award(userId, "trailblazer", 1) // coverage
		await award(userId, "first-responder", null) // coverage, tier 0
		await award(userId, "polyglot", 3) // coverage, highest tier

		const summary = (await getBadgeSummaries(env, [userId])).get(userId)

		expect(summary?.badgeCount).toBe(3)
		expect(summary?.topBadge).toEqual({ key: "polyglot", name: "Polyglot", tier: 3 })
	})

	it("breaks a same-tier, same-category tie by key ascending", async () => {
		const userId = await newUser()
		await award(userId, "trailblazer", 1) // coverage
		await award(userId, "first-responder", 1) // coverage, "first-responder" < "trailblazer"

		const summary = (await getBadgeSummaries(env, [userId])).get(userId)

		expect(summary?.badgeCount).toBe(2)
		expect(summary?.topBadge).toEqual({ key: "first-responder", name: "First Responder", tier: 1 })
	})

	it("excludes a tier-category award from topBadge but still counts it", async () => {
		const userId = await newUser()
		await award(userId, "lyricist", null) // tier category (idx 0), must be ignored
		await award(userId, "most-loved", null) // acclaim

		const summary = (await getBadgeSummaries(env, [userId])).get(userId)

		expect(summary?.badgeCount).toBe(2)
		expect(summary?.topBadge).toEqual({ key: "most-loved", name: "Most Loved", tier: undefined })
	})

	async function feature(userId: number, keys: string[]): Promise<void> {
		await pool.query("UPDATE users SET featured_badges = $1 WHERE id = $2", [
			JSON.stringify(keys),
			userId,
		])
	}

	it("resolves the featured badges in stored order with their awarded tiers", async () => {
		const userId = await newUser()
		await award(userId, "verified-contributor", 2)
		await award(userId, "most-loved", null)
		await feature(userId, ["most-loved", "verified-contributor"])

		const summary = (await getBadgeSummaries(env, [userId])).get(userId)

		expect(summary?.featured).toEqual([
			{ key: "most-loved", name: "Most Loved", tier: undefined },
			{ key: "verified-contributor", name: "Verified Contributor", tier: 2 },
		])
	})

	it("auto-features the user's top medals when they have featured nothing", async () => {
		const userId = await newUser()
		await award(userId, "most-loved", null)

		const summary = (await getBadgeSummaries(env, [userId])).get(userId)

		expect(summary?.featured).toEqual([
			{ key: "most-loved", name: "Most Loved", tier: undefined },
		])
	})

	it("auto-features the strongest medals by category, tier, then key, capped at the slot count", async () => {
		const userId = await newUser()
		await award(userId, "prolific", 2) // output
		await award(userId, "verified-contributor", 2) // output, same tier, key after "prolific"
		await award(userId, "karaoke-master", 3) // craft
		await award(userId, "trailblazer", 3) // coverage
		await award(userId, "sharp-ear", 3) // curation
		await award(userId, "fan-favorite", null) // acclaim, dropped past the cap
		await award(userId, "most-loved", null) // acclaim, dropped past the cap
		await award(userId, "lyricist", null) // tier category, excluded
		await award(userId, "community", null) // community, sorts last and drops past the cap

		const summary = (await getBadgeSummaries(env, [userId])).get(userId)

		expect(summary?.featured.map((b) => b.key)).toEqual([
			"prolific",
			"verified-contributor",
			"karaoke-master",
			"trailblazer",
			"sharp-ear",
		])
	})

	it("keeps an explicit featured selection instead of the auto default", async () => {
		const userId = await newUser()
		await award(userId, "verified-contributor", 2)
		await award(userId, "most-loved", null)
		await feature(userId, ["most-loved"])

		const summary = (await getBadgeSummaries(env, [userId])).get(userId)

		expect(summary?.featured).toEqual([
			{ key: "most-loved", name: "Most Loved", tier: undefined },
		])
	})

	it("features the community badge as topBadge for a community-only user", async () => {
		const userId = await newUser()
		await award(userId, "community", null)

		const summary = (await getBadgeSummaries(env, [userId])).get(userId)

		expect(summary?.badgeCount).toBe(1)
		expect(summary?.topBadge).toEqual({ key: "community", name: "Community", tier: undefined })
		expect(summary?.featured).toEqual([{ key: "community", name: "Community", tier: undefined }])
	})

	it("ranks an active supporter first and drops the badge from featured once the period ends", async () => {
		const userId = await newUser()
		await award(userId, "verified-contributor", 2)
		await award(userId, "most-loved", null)
		await pool.query(
			`INSERT INTO supporters (bmc_membership_id, level_name, status, started_at, current_period_end, event_at, user_id)
			VALUES ('m-1', 'Forte', 'active', 1000, $1, 1000, $2)`,
			[Math.floor(Date.now() / 1000) + 86_400, userId]
		)
		await feature(userId, ["supporter", "most-loved"])

		const active = (await getBadgeSummaries(env, [userId])).get(userId)
		expect(active?.badgeCount).toBe(3)
		expect(active?.topBadge?.key).toBe("supporter")
		expect(active?.featured[0]?.key).toBe("supporter")

		await pool.query("UPDATE supporters SET current_period_end = 1")
		const lapsed = (await getBadgeSummaries(env, [userId])).get(userId)
		expect(lapsed?.featured.map((b) => b.key)).toEqual(["most-loved"])
	})

	it("omits users with no awards from the map", async () => {
		const withAward = await newUser()
		const withoutAward = await newUser()
		await award(withAward, "most-loved", null)

		const summaries = await getBadgeSummaries(env, [withAward, withoutAward])

		expect(summaries.has(withAward)).toBe(true)
		expect(summaries.has(withoutAward)).toBe(false)
	})
})

describe("getBadgeSummaries empty input", () => {
	it("returns an empty map without issuing a query", async () => {
		let queries = 0
		const db = {
			prepare() {
				return {
					bind() {
						return this
					},
					async all() {
						queries++
						return { results: [] }
					},
				}
			},
		}
		const env = { DB: db } as unknown as Env

		const summaries = await getBadgeSummaries(env, [])

		expect(summaries.size).toBe(0)
		expect(queries).toBe(0)
	})
})
