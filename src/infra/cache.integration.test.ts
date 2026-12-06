import { randomUUID } from "node:crypto"
import Redis from "ioredis"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { KVCompat } from "./cache"

const shouldRun = process.env.RUN_INTEGRATION === "1"
const describeIntegration = shouldRun ? describe : describe.skip

describeIntegration("KVCompat versioned writes (integration)", () => {
	const url = process.env.INTEGRATION_REDIS_URL ?? process.env.REDIS_URL
	let redis: Redis
	let kv: KVCompat
	const key = `test:${randomUUID()}:r`
	const versionKey = `test:${randomUUID()}:rv`

	beforeAll(() => {
		if (!url) throw new Error("INTEGRATION_REDIS_URL or REDIS_URL is required")
		redis = new Redis(url)
		kv = new KVCompat(redis)
	})

	afterAll(async () => {
		await redis.del(key, versionKey)
		redis.disconnect()
	})

	it("writes a newer or equal version and refuses an older one", async () => {
		expect(await kv.putIfNewer(key, { version: 5, tag: "five" }, 60)).toBe(true)
		expect(await kv.putIfNewer(key, { version: 4, tag: "four" }, 60)).toBe(false)
		expect(JSON.parse((await kv.get(key)) ?? "{}").tag).toBe("five")
		expect(await kv.putIfNewer(key, { version: 5, tag: "again" }, 60)).toBe(true)
		expect(JSON.parse((await kv.get(key)) ?? "{}").tag).toBe("again")

		expect(await kv.putIfNewer(key, { version: 6, tag: "six" }, 60)).toBe(true)
		expect(JSON.parse((await kv.get(key)) ?? "{}").tag).toBe("six")
		expect(await redis.ttl(key)).toBeGreaterThan(0)
	})

	it("bumps a version past the floor and never back below a version it handed out", async () => {
		const now = Date.now()
		const first = await kv.bumpVersion(versionKey, now)
		expect(first).toBe(now)
		expect(await kv.bumpVersion(versionKey, now)).toBe(now + 1)
		expect(await kv.bumpVersion(versionKey, now - 1000)).toBe(now + 2)

		// Redis lost the counter: the next version still beats every earlier one.
		await redis.del(versionKey)
		const later = now + 5
		expect(await kv.bumpVersion(versionKey, later)).toBe(later)
	})

	it("counts a set's members", async () => {
		const setKey = `test:${randomUUID()}:set`
		expect(await kv.sAdd(setKey, ["a", "b", "a"])).toBe(true)
		expect(await kv.sCard(setKey)).toBe(2)
		await redis.del(setKey)
	})
})
