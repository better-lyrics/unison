import { config } from "@/config"
import type { Env } from "@/types"
import { afterEach, expect, it, vi } from "vitest"
import { KVCompat } from "./cache"
import { claimBootJobs } from "./run-once"

afterEach(() => vi.unstubAllEnvs())

it("retries an unconfirmed boot claim, then respects the replica that won", async () => {
	vi.stubEnv("RAILWAY_DEPLOYMENT_ID", "2ece26ff-0ada-4129-9a23-d71b1c7f4170")
	Object.assign(config.replicas, { bootClaimRetryMs: 1 })
	const keys = new Set<string>()
	let outages = 2
	const redis = {
		set: async (key: string) => {
			if (outages-- > 0) throw new Error("ECONNRESET")
			if (keys.has(key)) return null
			keys.add(key)
			return "OK"
		},
	}
	const env = { CACHE: new KVCompat(redis as never) } as Env

	expect(await claimBootJobs(env)).toBe(true)
	expect(await claimBootJobs(env)).toBe(false)
})
