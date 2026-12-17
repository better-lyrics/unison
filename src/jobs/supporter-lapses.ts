import { evictSupporterCaches, usersWhosePeriodEnded } from "@/db/supporters"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"

const log = new Logger("supporter-lapses")

const LAST_RUN_KEY = "supporters:lapses:last"
const DAY_SECONDS = 86_400

async function lastRun(env: Env, now: number): Promise<number> {
	const stored = Number(await env.CACHE.get(LAST_RUN_KEY))
	return Number.isFinite(stored) && stored > 0 ? stored : now - DAY_SECONDS
}

export async function evictLapsedSupporters(env: Env): Promise<number> {
	const now = Math.floor(Date.now() / 1000)
	const lapsed = await usersWhosePeriodEnded(env, await lastRun(env, now))
	await evictSupporterCaches(env, lapsed)
	await env.CACHE.put(LAST_RUN_KEY, String(now))
	log.info("lapsed supporters evicted", { evicted: lapsed.length })
	return lapsed.length
}
