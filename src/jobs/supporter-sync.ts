import { evictSupporterCaches, refreshMembership, usersWhosePeriodEnded } from "@/db/supporters"
import { activeSubscriptions } from "@/infra/bmc"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"

const log = new Logger("supporter-sync")

const LAST_RUN_KEY = "supporters:sync:last"
const DAY_SECONDS = 86_400

export interface SupporterSyncResult {
	seen: number
	unmatched: number
	invalid: number
	evicted: number
}

async function lastRun(env: Env, now: number): Promise<number> {
	const stored = Number(await env.CACHE.get(LAST_RUN_KEY))
	return Number.isFinite(stored) && stored > 0 ? stored : now - DAY_SECONDS
}

export async function runSupporterSync(env: Env): Promise<SupporterSyncResult | null> {
	const token = env.BMC_API_TOKEN
	if (!token) return null
	const now = Math.floor(Date.now() / 1000)
	const since = await lastRun(env, now)
	const changed = new Set<number>()
	const counters = { invalid: 0 }
	let seen = 0
	let unmatched = 0
	for await (const subscription of activeSubscriptions(token, counters)) {
		seen++
		const userId = await refreshMembership(env, subscription)
		if (userId === undefined) unmatched++
		else if (userId !== null) changed.add(userId)
	}
	for (const userId of await usersWhosePeriodEnded(env, since)) changed.add(userId)
	await evictSupporterCaches(env, [...changed])
	await env.CACHE.put(LAST_RUN_KEY, String(now))
	const result = { seen, unmatched, invalid: counters.invalid, evicted: changed.size }
	log.info("supporter sync complete", { ...result })
	return result
}
