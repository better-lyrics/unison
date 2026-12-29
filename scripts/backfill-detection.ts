import { closeRedis } from "@/infra/cache"
import { closePool } from "@/infra/database"
import { createEnv } from "@/infra/env"
import { Logger } from "@/infra/logger"
import { backfillFormatDetection } from "@/jobs/backfill-format-detection"
import { backfillNorms } from "@/jobs/backfill-norms"

const log = new Logger("backfill")

async function main() {
	const env = createEnv()
	log.info("format and sync type finished", await backfillFormatDetection(env))
	log.info("norms finished", await backfillNorms(env))
	await env.LOOKUP_PURGE?.drain()
	await closePool()
	await closeRedis()
}

main().catch((err) => {
	log.error("backfill failed", { error: (err as Error).message })
	process.exit(1)
})
