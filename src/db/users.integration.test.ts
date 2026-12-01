import { getOrCreateUser } from "@/db/users"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
} from "@/test/integration-harness"
import { afterAll, afterEach, beforeAll, expect, it } from "vitest"

const KEY = `${process.pid.toString(16).padStart(8, "0")}${"e".repeat(56)}`

describeIntegration("getOrCreateUser (integration)", () => {
	let db: IntegrationDb

	beforeAll(async () => {
		db = await openIntegrationDb()
	})

	afterAll(async () => {
		await db.pool.end()
	})

	afterEach(async () => {
		await db.pool.query("DELETE FROM key_origins WHERE key_id = $1", [KEY])
		await db.pool.query("DELETE FROM users WHERE key_id = $1", [KEY])
	})

	it("regression: concurrent first requests from a new key all get the same user", async () => {
		const users = await Promise.all(Array.from({ length: 8 }, () => getOrCreateUser(db.env, KEY)))
		expect(new Set(users.map((u) => u.id)).size).toBe(1)
	})

	it("records where a new key came from once, with the IP only as a salted hash", async () => {
		const env = { ...db.env, KEY_ORIGIN_SALT: "integration-salt" }
		const origin = { ip: "203.0.113.7", asn: 64500, edge: true, flagged: false }
		await Promise.all([
			getOrCreateUser(env, KEY, origin),
			getOrCreateUser(env, KEY, { ip: "198.51.100.9", asn: 64501, edge: false, flagged: false }),
		])
		await getOrCreateUser(env, KEY, { ip: "192.0.2.1", asn: 64502, edge: false, flagged: false })

		const { rows } = await db.pool.query(
			"SELECT ip_hash, asn, edge FROM key_origins WHERE key_id = $1",
			[KEY]
		)
		expect(rows).toHaveLength(1)
		expect(rows[0].ip_hash).toMatch(/^[0-9a-f]{64}$/)
		expect(JSON.stringify(rows[0])).not.toMatch(/203\.0\.113|198\.51\.100|192\.0\.2/)
		expect([64500, 64501]).toContain(Number(rows[0].asn))
	})
})
