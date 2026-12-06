import { readFileSync } from "node:fs"
import { D1Compat } from "@/infra/database"
import { makeMemoryCache, wipeCouncilTables } from "@/test/integration-harness"
import type { Env } from "@/types"
import pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { getSupporterStanding } from "./supporter-standing"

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
})
