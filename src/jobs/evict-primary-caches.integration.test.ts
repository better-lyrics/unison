import { evictContestedPrimaries } from "@/jobs/evict-primary-caches"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedLyric,
	seedUser,
	wipeRevisionData,
} from "@/test/integration-harness"
import { readRevisionFixture } from "@/test/lyric-fixtures"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"

const LRC = readRevisionFixture("amazing-grace.lrc")
const CONTESTED = "LZTOfQiudx0"
const SOLE = "HsBfV2A5dUY"

describeIntegration("contested primary eviction (integration)", () => {
	let db: IntegrationDb

	beforeAll(async () => {
		db = await openIntegrationDb()
	})

	afterAll(async () => {
		await wipeRevisionData(db)
		await db.pool.end()
	})

	beforeEach(async () => {
		await wipeRevisionData(db)
		await db.pool.query("DELETE FROM boot_tasks")
	})

	it("evicts the lookup cache of every video with two servable variants, once", async () => {
		await seedLyric(db, await seedUser(db, "a".repeat(64)), {
			lyrics: LRC,
			format: "lrc",
			videoId: CONTESTED,
		})
		await seedLyric(db, await seedUser(db, "b".repeat(64)), {
			lyrics: LRC,
			format: "lrc",
			videoId: CONTESTED,
		})
		await seedLyric(db, await seedUser(db, "c".repeat(64)), {
			lyrics: LRC,
			format: "lrc",
			videoId: SOLE,
		})
		db.cache.store.set(`v:${CONTESTED}`, "cached")
		db.cache.store.set(`v:${SOLE}`, "cached")

		expect(await evictContestedPrimaries(db.env)).toBe(1)
		expect(db.cache.store.has(`v:${CONTESTED}`)).toBe(false)
		expect(db.cache.store.has(`v:${SOLE}`)).toBe(true)

		db.cache.store.set(`v:${CONTESTED}`, "cached")
		expect(await evictContestedPrimaries(db.env)).toBeNull()
		expect(db.cache.store.has(`v:${CONTESTED}`)).toBe(true)
	})
})
