import { describe, expect, it, vi } from "vitest"
import { KVCompat } from "./cache"

function mockRedis() {
	const store = new Map<string, string>()
	return {
		set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
			const nx = args.includes("NX")
			if (nx && store.has(key)) return null
			store.set(key, value)
			return "OK"
		}),
		get: vi.fn(async (key: string) => store.get(key) ?? null),
		setex: vi.fn(),
		del: vi.fn(),
		store,
	}
}

describe("KVCompat.setNX", () => {
	it("returns true when key is new", async () => {
		const kv = new KVCompat(mockRedis() as never)
		expect(await kv.setNX("k", "v", 60)).toBe(true)
	})

	it("returns false when key already exists", async () => {
		const redis = mockRedis()
		const kv = new KVCompat(redis as never)
		await kv.setNX("k", "v", 60)
		expect(await kv.setNX("k", "v", 60)).toBe(false)
	})
})

describe("KVCompat resilience", () => {
	const broken = (method: string) => ({
		[method]: vi.fn(async () => {
			throw new Error("ECONNRESET")
		}),
	})

	it("get returns null when redis throws", async () => {
		const kv = new KVCompat(broken("get") as never)
		expect(await kv.get("k")).toBeNull()
	})

	it("put swallows errors", async () => {
		const kv = new KVCompat(broken("setex") as never)
		await expect(kv.put("k", "v", { expirationTtl: 60 })).resolves.toBeUndefined()
	})

	it("delete swallows errors", async () => {
		const kv = new KVCompat(broken("del") as never)
		await expect(kv.delete("k")).resolves.toBeUndefined()
	})

	it("claim returns null when redis throws, so nobody wins an unconfirmed claim", async () => {
		const kv = new KVCompat(broken("set") as never)
		expect(await kv.claim("k", 60)).toBeNull()
	})

	it("setNX returns true (fail-open) when redis throws", async () => {
		const kv = new KVCompat(broken("set") as never)
		expect(await kv.setNX("k", "v", 60)).toBe(true)
	})

	it("getDel returns null when redis throws", async () => {
		const kv = new KVCompat(broken("getdel") as never)
		expect(await kv.getDel("k")).toBeNull()
	})
})

describe("KVCompat.getDel", () => {
	it("returns the value and deletes the key atomically", async () => {
		const redis = {
			getdel: vi.fn(async (key: string) => (key === "challenge:abc" ? "1" : null)),
		}
		const kv = new KVCompat(redis as never)
		expect(await kv.getDel("challenge:abc")).toBe("1")
		expect(await kv.getDel("challenge:missing")).toBeNull()
		expect(redis.getdel).toHaveBeenCalledWith("challenge:abc")
	})
})
