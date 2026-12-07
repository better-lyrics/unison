import { readFileSync } from "node:fs"
import { config } from "@/config"
import { D1Compat } from "@/infra/database"
import { makeMemoryCache, wipeCouncilTables } from "@/test/integration-harness"
import type { Env } from "@/types"
import pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { type MembershipState, getSupporterStanding } from "./supporter-standing"
import {
	applyMembership,
	linkSupporter,
	listCreditedSupporters,
	refreshMembership,
} from "./supporters"

const { Pool } = pg

const shouldRun = process.env.RUN_INTEGRATION === "1"
const describeIntegration = shouldRun ? describe : describe.skip

describeIntegration("supporters (integration)", () => {
	const url = process.env.INTEGRATION_DATABASE_URL ?? process.env.DATABASE_URL
	let pool: pg.Pool
	let env: Env
	let userSeq = 0
	let membershipSeq = 0

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
		(await pool.query(sql, params)).rows[0] as T

	beforeAll(async () => {
		if (!url) throw new Error("INTEGRATION_DATABASE_URL or DATABASE_URL is required")
		pool = new Pool({ connectionString: url })
		const schema = readFileSync(new URL("../../schema.sql", import.meta.url), "utf-8")
		await pool.query(schema)
		env = { DB: new D1Compat(pool), CACHE: makeMemoryCache() } as unknown as Env
	})

	afterAll(async () => {
		await pool.end()
	})

	async function wipe() {
		env = { DB: env.DB, CACHE: makeMemoryCache() } as unknown as Env
		await pool.query("DELETE FROM supporters")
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
		await pool.query("DELETE FROM users")
		await pool.query("DELETE FROM public_keys")
	}

	beforeEach(wipe)

	async function newUser(): Promise<number> {
		userSeq++
		const keyId = userSeq.toString(16).padStart(64, "0")
		const row = await one<{ id: number }>("INSERT INTO users (key_id) VALUES ($1) RETURNING id", [
			keyId,
		])
		return row.id
	}

	async function membership(m: {
		userId: number
		level: string
		status: string
		end: number
		start?: number
	}): Promise<void> {
		membershipSeq++
		const now = Math.floor(Date.now() / 1000)
		await pool.query(
			`INSERT INTO supporters (bmc_membership_id, level_name, status, started_at,
				current_period_end, event_at, user_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[`m-${membershipSeq}`, m.level, m.status, m.start ?? now - 86_400, m.end, now, m.userId]
		)
	}

	function state(over: Partial<MembershipState>): MembershipState {
		return {
			membershipId: "m-1",
			email: "listener@example.com",
			name: "Listener",
			levelName: "Forte",
			status: "active",
			startedAt: 1_700_000_000,
			currentPeriodEnd: Math.floor(Date.now() / 1000) + 86_400,
			eventAt: 1_700_000_000,
			...over,
		}
	}

	async function keyOf(userId: number): Promise<string> {
		return (await one<{ key_id: string }>("SELECT key_id FROM users WHERE id = $1", [userId]))
			.key_id
	}

	it("counts only a qualifying, unpaused membership whose period has not ended", async () => {
		const now = Math.floor(Date.now() / 1000)
		const forte = await newUser()
		const piano = await newUser()
		const paused = await newUser()
		const lapsed = await newUser()
		await membership({ userId: forte, level: "Forte", status: "canceled", end: now + 86_400 })
		await membership({ userId: piano, level: "Piano", status: "active", end: now + 86_400 })
		await membership({ userId: paused, level: "Fortissimo", status: "paused", end: now + 86_400 })
		await membership({
			userId: lapsed,
			level: "Forte",
			status: "active",
			end: now - 60,
			start: now - 90 * 86_400,
		})

		expect((await getSupporterStanding(env, forte))?.active).toBe(true)
		expect(await getSupporterStanding(env, piano)).toBeNull()
		expect((await getSupporterStanding(env, paused))?.active).toBe(false)
		expect(await getSupporterStanding(env, lapsed)).toEqual({
			active: false,
			since: now - 90 * 86_400,
			until: now - 60,
		})
	})

	it("regression: an active membership without a start date still counts", async () => {
		const now = Math.floor(Date.now() / 1000)
		const userId = await newUser()
		await pool.query(
			`INSERT INTO supporters (bmc_membership_id, level_name, status, started_at,
				current_period_end, event_at, user_id) VALUES ('m-nostart', 'Forte', 'active', NULL, $1, $2, $3)`,
			[now + 86_400, now, userId]
		)
		expect((await getSupporterStanding(env, userId))?.active).toBe(true)
	})

	it("ignores a webhook state older than the stored one", async () => {
		await applyMembership(env, state({ status: "active", eventAt: 200 }))
		await applyMembership(env, state({ status: "paused", eventAt: 100 }))
		expect((await one<{ status: string }>("SELECT status FROM supporters")).status).toBe("active")
	})

	it("puts supporter first in a custom featured set on link, within the slot cap", async () => {
		const userId = await newUser()
		await pool.query("UPDATE users SET featured_badges = $1 WHERE id = $2", [
			JSON.stringify(["prolific", "polyglot", "trailblazer", "sharp-ear", "most-loved"]),
			userId,
		])
		await applyMembership(env, state({}))
		expect(await linkSupporter(env, "m-1", await keyOf(userId))).toBe("linked")
		const featured = JSON.parse(
			(
				await one<{ featured_badges: string }>("SELECT featured_badges FROM users WHERE id = $1", [
					userId,
				])
			).featured_badges
		)
		expect(featured).toEqual(["supporter", "prolific", "polyglot", "trailblazer", "sharp-ear"])
	})

	it("credits only active, linked, unbanned supporters, longest-supporting first", async () => {
		const now = Math.floor(Date.now() / 1000)
		const newer = await newUser()
		const older = await newUser()
		const banned = await newUser()
		const lapsed = await newUser()
		const paused = await newUser()
		const piano = await newUser()
		await pool.query("UPDATE users SET nickname = 'Ren' WHERE id = $1", [older])
		await pool.query("UPDATE users SET banned_at = $1 WHERE id = $2", [now, banned])
		await membership({ userId: newer, level: "Fortissimo", status: "active", end: now + 86_400 })
		await membership({
			userId: older,
			level: "Forte",
			status: "active",
			end: now + 86_400,
			start: now - 60 * 86_400,
		})
		await membership({ userId: banned, level: "Forte", status: "active", end: now + 86_400 })
		await membership({ userId: lapsed, level: "Forte", status: "active", end: now - 60 })
		await membership({ userId: paused, level: "Forte", status: "paused", end: now + 86_400 })
		await membership({ userId: piano, level: "Piano", status: "active", end: now + 86_400 })
		await applyMembership(env, state({ membershipId: "unlinked" }))

		const credits = await listCreditedSupporters(env)
		const newerKey = await keyOf(newer)
		expect(credits.map((c) => c.keyId)).toEqual([await keyOf(older), newerKey])
		expect(credits[0]).toMatchObject({ name: "Ren", handle: "ren" })
		expect(credits[0].url).toBe(`${config.og.siteOrigin}/u/ren`)
		expect(credits[1].url).toBe(`${config.og.siteOrigin}/curator/${newerKey}`)
	})

	it("drops the cached credits when a membership is linked", async () => {
		expect(await listCreditedSupporters(env)).toEqual([])
		const userId = await newUser()
		await applyMembership(env, state({}))
		await linkSupporter(env, "m-1", await keyOf(userId))
		expect((await listCreditedSupporters(env)).map((c) => c.keyId)).toEqual([await keyOf(userId)])
	})

	it("creates an unlinked row for a qualifying membership the webhook never sent", async () => {
		const now = Math.floor(Date.now() / 1000)
		const subscription = {
			membershipId: "1147015",
			status: "active" as const,
			paused: false,
			levelId: "347723",
			name: "Listener",
			startedAt: 1_700_000_000,
			currentPeriodEnd: now + 86_400,
			fetchedAt: now,
		}
		expect(await refreshMembership(env, subscription)).toEqual({ outcome: "created", userId: null })
		expect(
			await one("SELECT level_name, status, user_id, started_at, event_at FROM supporters")
		).toEqual({
			level_name: "Forte",
			status: "active",
			user_id: null,
			started_at: 1_700_000_000,
			event_at: 0,
		})

		const piano = { ...subscription, membershipId: "1147016", levelId: "347721" }
		expect((await refreshMembership(env, piano)).outcome).toBe("missing")
		expect((await one<{ n: string }>("SELECT count(*) AS n FROM supporters")).n).toBe("1")
	})

	it("applies the API's pause state and level to an existing row", async () => {
		const userId = await newUser()
		await applyMembership(env, state({}))
		await linkSupporter(env, "m-1", await keyOf(userId))
		const now = Math.floor(Date.now() / 1000)
		const subscription = {
			membershipId: "m-1",
			status: "active" as const,
			paused: true,
			levelId: "347723",
			name: null,
			startedAt: null,
			currentPeriodEnd: now + 86_400,
			fetchedAt: now,
		}
		expect(await refreshMembership(env, subscription)).toEqual({ outcome: "changed", userId })
		expect((await getSupporterStanding(env, userId))?.active).toBe(false)
		await refreshMembership(env, { ...subscription, paused: false })
		expect((await getSupporterStanding(env, userId))?.active).toBe(true)
		await refreshMembership(env, { ...subscription, paused: false, levelId: "999999" })
		expect((await getSupporterStanding(env, userId))?.active).toBe(true)
		await refreshMembership(env, { ...subscription, paused: false, levelId: "347721" })
		expect(await getSupporterStanding(env, userId)).toBeNull()
	})

	it("keeps a webhook state that arrived after the API page was fetched", async () => {
		const now = Math.floor(Date.now() / 1000)
		await applyMembership(env, state({ status: "paused", eventAt: now }))
		await refreshMembership(env, {
			membershipId: "m-1",
			status: "active",
			paused: false,
			levelId: "347723",
			name: null,
			startedAt: null,
			currentPeriodEnd: now + 40 * 86_400,
			fetchedAt: now - 5,
		})
		const row = await one<{ status: string; current_period_end: number }>(
			"SELECT status, current_period_end FROM supporters"
		)
		expect(row).toEqual({ status: "paused", current_period_end: now + 40 * 86_400 })
	})

	it("regression: a row the sync creates never outranks a webhook", async () => {
		await refreshMembership(env, {
			membershipId: "m-1",
			status: "active",
			paused: false,
			levelId: "347723",
			name: null,
			startedAt: 1_700_000_000,
			currentPeriodEnd: Math.floor(Date.now() / 1000) + 86_400,
			fetchedAt: Math.floor(Date.now() / 1000),
		})
		await applyMembership(env, state({ status: "paused", eventAt: 1_700_000_000 }))
		expect((await one<{ status: string }>("SELECT status FROM supporters")).status).toBe("paused")
	})

	it("regression: a sync row without a start date takes the webhook's start date", async () => {
		await refreshMembership(env, {
			membershipId: "m-1",
			status: "active",
			paused: false,
			levelId: "347723",
			name: null,
			startedAt: null,
			currentPeriodEnd: Math.floor(Date.now() / 1000) + 86_400,
			fetchedAt: Math.floor(Date.now() / 1000),
		})
		await applyMembership(env, state({ startedAt: 1_650_000_000, eventAt: 1_700_000_000 }))
		expect(
			(await one<{ started_at: number }>("SELECT started_at FROM supporters")).started_at
		).toBe(1_650_000_000)
	})
})
