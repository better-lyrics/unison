import { setTimeout as sleep } from "node:timers/promises"
import { config } from "@/config"
import { recordLabel, videosToCheck } from "@/db/ai-songs"
import { invalidateCacheForHomeVideos } from "@/db/lyrics"
import { Logger } from "@/infra/logger"
import { createCircuitBreaker } from "@/infra/outbound-limiter"
import type { Env } from "@/types"
import { videoAiLabel } from "@/utils/innertube"

const log = new Logger("ai-songs")
const { perRun, delayMs, runBudgetMs, breaker } = config.aiSongs
const circuit = createCircuitBreaker(breaker)
const paused = () => circuit.stateOf().openUntil > Date.now()
let running = false

export async function checkAiSongs(env: Env): Promise<{ checked: number; changed: number }> {
	if (running || paused()) return { checked: 0, changed: 0 }
	running = true
	const changed: string[] = []
	let checked = 0
	const deadline = Date.now() + runBudgetMs
	try {
		for (const videoId of await videosToCheck(env, perRun)) {
			if (paused() || Date.now() > deadline) break
			let label: boolean | null
			try {
				label = await videoAiLabel(videoId)
				circuit.recordSuccess()
			} catch (err) {
				circuit.recordFailure()
				log.warn("label check failed", { videoId, error: (err as Error).message })
				continue
			} finally {
				await sleep(delayMs)
			}
			if (await recordLabel(env, videoId, label)) changed.push(videoId)
			checked++
		}
	} finally {
		running = false
		if (changed.length > 0) await invalidateCacheForHomeVideos(env, changed)
	}
	return { checked, changed: changed.length }
}
