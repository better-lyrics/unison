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

type AiSongCheck = {
	checked: number
	changed: number
	unanswered: number
}

export async function checkAiSongs(env: Env): Promise<AiSongCheck> {
	const totals: AiSongCheck = { checked: 0, changed: 0, unanswered: 0 }
	if (running || paused()) return totals
	running = true
	const deadline = Date.now() + runBudgetMs
	try {
		for (const videoId of await videosToCheck(env, perRun)) {
			if (paused() || Date.now() > deadline) break
			let label: boolean | null
			try {
				label = await videoAiLabel(videoId)
				if (label === null) circuit.recordFailure()
				else circuit.recordSuccess()
			} catch (err) {
				circuit.recordFailure()
				log.warn("label check failed", { videoId, error: (err as Error).message })
				continue
			} finally {
				await sleep(delayMs)
			}
			totals.checked++
			if (label === null) totals.unanswered++
			if (await recordLabel(env, videoId, label)) {
				totals.changed++
				await invalidateCacheForHomeVideos(env, [videoId])
			}
		}
	} finally {
		running = false
	}
	return totals
}
