import {
	type RefreshOutcome,
	evictSupporterCaches,
	refreshMembership,
	usersWhosePeriodEnded,
} from "@/db/supporters"
import { activeSubscriptions } from "@/infra/bmc"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"

const log = new Logger("supporter-sync")

const LAST_RUN_KEY = "supporters:sync:last"
const DAY_SECONDS = 86_400

export interface SupporterSyncResult {
	seen: number
	invalid: number
	outcomes: Record<RefreshOutcome, number>
	evicted: number
}

async function lastRun(env: Env, now: number): Promise<number> {
	const stored = Number(await env.CACHE.get(LAST_RUN_KEY))
	return Number.isFinite(stored) && stored > 0 ? stored : now - DAY_SECONDS
}

export async function runSupporterSync(env: Env): Promise<SupporterSyncResult> {
	const now = Math.floor(Date.now() / 1000)
	const since = await lastRun(env, now)
	const changed = new Set<number>()
	const counters = { invalid: 0 }
	const outcomes: Record<RefreshOutcome, number> = {
		created: 0,
		missing: 0,
		paused: 0,
		unchanged: 0,
		changed: 0,
	}
	let seen = 0
	let apiFailed = false
	const token = env.BMC_API_TOKEN
	if (token) {
		try {
			for await (const subscription of activeSubscriptions(token, counters)) {
				seen++
				const { outcome, userId } = await refreshMembership(env, subscription)
				outcomes[outcome]++
				if (outcome === "changed" && userId !== null) changed.add(userId)
			}
		} catch (err) {
			apiFailed = true
			log.error("supporter sync api pass failed", { error: (err as Error).message })
		}
	}
	for (const userId of await usersWhosePeriodEnded(env, since)) changed.add(userId)
	await evictSupporterCaches(env, [...changed])
	if (!apiFailed) await env.CACHE.put(LAST_RUN_KEY, String(now))
	const result = { seen, invalid: counters.invalid, outcomes, evicted: changed.size }
	log.info("supporter sync complete", { ...result })
	return result
}
