import { setTimeout as sleep } from "node:timers/promises"
import { config } from "@/config"
import type { Env } from "@/types"
import { cron } from "@elysiajs/cron"

const TICK_MS = 60_000

/** A cron that one replica runs per tick. */
export function sharedCron<Name extends string>(
	env: Env,
	options: { name: Name; pattern: string; timezone?: string; run: () => Promise<void> }
) {
	return cron({
		...options,
		async run() {
			const tick = Math.round(Date.now() / TICK_MS)
			if (await env.CACHE.claim(`cron:${options.name}:${tick}`, config.replicas.cronClaimSec)) {
				await options.run()
			}
		},
	})
}

/**
 * True for one replica per deployment, so a crash restart does not repeat the boot jobs. The claim
 * never expires, and waits for Redis when it cannot be confirmed.
 */
export async function claimBootJobs(env: Env): Promise<boolean> {
	const deployment = process.env.RAILWAY_DEPLOYMENT_ID
	if (!deployment) return true
	while (true) {
		const claimed = await env.CACHE.claim(`boot-jobs:${deployment}`)
		if (claimed !== null) return claimed
		await sleep(config.replicas.bootClaimRetryMs)
	}
}
