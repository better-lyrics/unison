import { config } from "@/config"
import type { Env } from "@/types"
import { afterEach, expect, it, vi } from "vitest"
import { claimBootJobs } from "./run-once"

afterEach(() => vi.unstubAllEnvs())

it("retries an unconfirmed boot claim, then respects the replica that won", async () => {
	vi.stubEnv("RAILWAY_DEPLOYMENT_ID", "2ece26ff-0ada-4129-9a23-d71b1c7f4170")
	Object.assign(config.replicas, { bootClaimRetryMs: 1 })
	const answers = [null, null, true, false]
	const env = { CACHE: { claim: async () => answers.shift() } } as unknown as Env

	expect(await claimBootJobs(env)).toBe(true)
	expect(await claimBootJobs(env)).toBe(false)
	expect(answers).toEqual([])
})
