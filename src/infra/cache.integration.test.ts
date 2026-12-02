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

	beforeAll(() => {
		if (!url) throw new Error("INTEGRATION_REDIS_URL or REDIS_URL is required")
		redis = new Redis(url)
		kv = new KVCompat(redis)
	})

	afterAll(async () => {
		await redis.del(key)
		redis.disconnect()
	})

	it("writes a newer version and refuses an older or equal one", async () => {
		expect(await kv.putIfNewer(key, { version: 5, tag: "five" }, 60)).toBe(true)
		expect(await kv.putIfNewer(key, { version: 4, tag: "four" }, 60)).toBe(false)
		expect(await kv.putIfNewer(key, { version: 5, tag: "again" }, 60)).toBe(false)
		expect(JSON.parse((await kv.get(key)) ?? "{}").tag).toBe("five")

		expect(await kv.putIfNewer(key, { version: 6, tag: "six" }, 60)).toBe(true)
		expect(JSON.parse((await kv.get(key)) ?? "{}").tag).toBe("six")
		expect(await redis.ttl(key)).toBeGreaterThan(0)
	})
})
