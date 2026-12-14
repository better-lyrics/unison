import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { config, configOverridesActive } from "@/config"
import { refreshCatalogue } from "@/db/avatar-presets"
import { pruneKeyOrigins } from "@/db/key-origins"
import { pruneVoteBudgetLedger } from "@/db/vote-budget"
import { closeRedis } from "@/infra/cache"
import { closePool } from "@/infra/database"
import { createEnv } from "@/infra/env"
import { httpCompression } from "@/infra/http-compression"
import { Logger, flushLogs } from "@/infra/logger"
import { startWatchdog } from "@/infra/watchdog"
import { backfillArtwork } from "@/jobs/backfill-artwork"
import { backfillAvatarPresets } from "@/jobs/backfill-avatar-presets"
import { backfillBadges } from "@/jobs/backfill-badges"
import { backfillConfidence } from "@/jobs/backfill-confidence"
import { backfillCouncilEvents } from "@/jobs/backfill-council-events"
import { backfillEffectiveVotes } from "@/jobs/backfill-effective-votes"
import { backfillFormatDetection } from "@/jobs/backfill-format-detection"
import { backfillLanguage } from "@/jobs/backfill-language"
import { backfillNorms } from "@/jobs/backfill-norms"
import { backfillRevisions } from "@/jobs/backfill-revisions"
import { backfillSyncType } from "@/jobs/backfill-synctype"
import { backfillTextSearch } from "@/jobs/backfill-text-search"
import { backfillVideoIds } from "@/jobs/backfill-video-ids"
import { backfillVideoLinks } from "@/jobs/backfill-video-links"
import { backfillXp } from "@/jobs/backfill-xp"
import { checkSoleConfirmers } from "@/jobs/board-credit"
import { cleanupFulfilledRequests } from "@/jobs/cleanup-fulfilled-requests"
import { runDumpJob } from "@/jobs/dump"
import { evictContestedPrimaries } from "@/jobs/evict-primary-caches"
import { pruneNotifications, queueOwnerReminders } from "@/jobs/notifications"
import { startRefreshFlusher } from "@/jobs/refresh-flusher"
import { RELEASE_CRON, releaseFreshUploads } from "@/jobs/release-fresh-uploads"
import { resyncVoteCounts } from "@/jobs/resync-vote-counts"
import { prepareStanding, settleBans, updateScores } from "@/jobs/score-updater"
import { runSupporterSync } from "@/jobs/supporter-sync"
import { auditThresholds } from "@/jobs/threshold-audit"
import {
	backfillRivalStrikes,
	backfillVoteIntegrity,
	runCliquePass,
	runCohortDetector,
	runVoteIntegrity,
} from "@/jobs/vote-integrity"
import { adminRoutes } from "@/routes/admin"
import { artworkRoutes } from "@/routes/artwork"
import { authRoutes } from "@/routes/auth"
import { avatarRoutes } from "@/routes/avatars"
import { badgeRoutes } from "@/routes/badges"
import { committeeBotRoutes } from "@/routes/committee"
import { compatRoutes } from "@/routes/compat"
import { councilRoutes } from "@/routes/council"
import { examRoutes } from "@/routes/exam"
import { feedRoutes } from "@/routes/feed"
import { identityRoutes } from "@/routes/identity"
import { leaderboardRoutes } from "@/routes/leaderboard"
import { linkRoutes, linkStartRoutes } from "@/routes/links"
import { lyricsRoutes } from "@/routes/lyrics"
import { migrationRoutes } from "@/routes/migrations"
import { notificationRoutes } from "@/routes/notifications"
import { ogRoutes } from "@/routes/og"
import { providerEntryRoutes, rankingRoutes } from "@/routes/provider-entries"
import { requestRoutes } from "@/routes/requests"
import { reviewQueueBotRoutes, reviewQueueRoutes } from "@/routes/review-queue"
import { revisionBotRoutes, revisionRoutes } from "@/routes/revisions"
import { supporterRoutes } from "@/routes/supporters"
import { translateRoutes } from "@/routes/translate"
import { userRoutes } from "@/routes/users"
import { videoLinkRoutes } from "@/routes/video-links"
import { voteBotRoutes, voteRoutes } from "@/routes/votes"
import { webhookRoutes } from "@/routes/webhooks"
import { backfillArtworkFallbacks, evictArtworkFallbacks } from "@/services/artwork-fallback"
import { sharePage } from "@/share-meta"
import { htmlDocument, loadSpa, serveSpa } from "@/spa"
import { cors } from "@elysiajs/cors"
import { cron } from "@elysiajs/cron"
import { node } from "@elysiajs/node"
import { Elysia, NotFoundError } from "elysia"

const env = createEnv()
const log = new Logger("app")
const httpLog = new Logger("http")
const cronLog = new Logger("cron")
const erroredRequests = new WeakSet<Request>()

if (configOverridesActive) log.info("config overrides active")

const SPA = loadSpa(resolve(process.cwd(), "web/dist"))

const app = new Elysia({ adapter: node() })
	.use(
		cors({
			origin: true,
			methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
			allowedHeaders: ["Content-Type", "Authorization", "X-Device-ID", "X-Key-ID", "If-None-Match"],
			exposeHeaders: ["ETag", "Retry-After"],
			maxAge: 86400,
		})
	)
	.use(httpCompression)
	.onParse(({ request, set }) => {
		const len = request.headers.get("content-length")
		if (len && Number(len) > config.http.maxBodyBytes) {
			set.status = 413
			return { success: false, error: "Payload too large" }
		}
	})
	.use(
		cron({
			name: "score-updater",
			pattern: "0 */6 * * *",
			async run() {
				cronLog.info("starting score update")
				await runVoteIntegrity(env).catch((err) =>
					cronLog.error("vote integrity failed", { error: (err as Error).message })
				)
				const result = await updateScores(env)
				cronLog.info("score update complete", { updated: result.updated })
			},
		})
	)
	.use(
		cron({
			name: "vote-cohorts",
			pattern: config.voteIntegrity.cohort.schedule,
			timezone: "UTC",
			async run() {
				try {
					await runCohortDetector(env)
				} catch (err) {
					cronLog.error("vote cohort detector failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "vote-cliques",
			pattern: config.voteIntegrity.clique.schedule,
			timezone: "UTC",
			async run() {
				try {
					const result = await runCliquePass(env)
					cronLog.info("clique pass complete", result)
				} catch (err) {
					cronLog.error("clique pass failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "dump",
			pattern: "15 15 * * *",
			timezone: "UTC",
			async run() {
				cronLog.info("starting daily dump")
				const result = await runDumpJob(env)
				if (result.status === "failed") {
					cronLog.error("daily dump failed", result)
				} else if (result.status === "skipped") {
					cronLog.warn("daily dump skipped", result)
				} else {
					cronLog.info("daily dump complete", result)
				}
			},
		})
	)
	.use(
		cron({
			name: "artwork-fallback-eviction",
			pattern: config.artwork.fallback.evictSchedule,
			timezone: "UTC",
			async run() {
				try {
					const result = await evictArtworkFallbacks(env)
					if (result.evicted > 0) cronLog.info("artwork fallback eviction complete", result)
				} catch (err) {
					cronLog.error("artwork fallback eviction failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "threshold-audit",
			pattern: config.thresholdAudit.schedule,
			timezone: "UTC",
			async run() {
				if (!config.thresholdAudit.enabled) return
				try {
					cronLog.info("starting threshold check")
					const result = await auditThresholds(env)
					cronLog.info("threshold check complete", result)
				} catch (err) {
					cronLog.error("threshold check failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "owner-reminders",
			pattern: "5 * * * *",
			timezone: "UTC",
			async run() {
				try {
					const due = await queueOwnerReminders(env)
					if (due > 0) cronLog.info("owner reminders checked", { due })
				} catch (err) {
					cronLog.error("owner reminders failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "notification-prune",
			pattern: "40 3 * * *",
			timezone: "UTC",
			async run() {
				try {
					const pruned = await pruneNotifications(env)
					cronLog.info("notification prune complete", { pruned })
				} catch (err) {
					cronLog.error("notification prune failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "board-credit-check",
			pattern: "10 4 * * *",
			timezone: "UTC",
			async run() {
				try {
					const { keys, notified } = await checkSoleConfirmers(env)
					if (keys.length > 0)
						cronLog.info("board credit check complete", { keys: keys.length, notified })
				} catch (err) {
					cronLog.error("board credit check failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "matured-votes",
			pattern: "20 * * * *",
			timezone: "UTC",
			async run() {
				try {
					const { repaired } = await resyncVoteCounts(env, { maturedOnly: true })
					if (repaired > 0) cronLog.info("matured votes counted", { repaired })
				} catch (err) {
					cronLog.error("matured votes failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "fresh-upload-release",
			pattern: RELEASE_CRON,
			timezone: "UTC",
			async run() {
				try {
					const released = await releaseFreshUploads(env)
					if (released.videosEvicted + released.fulfilled > 0) {
						cronLog.info("release pass complete", released)
					}
				} catch (err) {
					cronLog.error("fresh upload release failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "vote-budget-prune",
			pattern: "50 3 * * *",
			timezone: "UTC",
			async run() {
				try {
					const pruned = await pruneVoteBudgetLedger(env)
					cronLog.info("vote budget prune complete", { pruned })
				} catch (err) {
					cronLog.error("vote budget prune failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "key-origin-prune",
			pattern: "55 3 * * *",
			timezone: "UTC",
			async run() {
				try {
					const pruned = await pruneKeyOrigins(env)
					cronLog.info("key origin prune complete", { pruned })
				} catch (err) {
					cronLog.error("key origin prune failed", { error: (err as Error).message })
				}
			},
		})
	)
	.use(
		cron({
			name: "supporter-sync",
			pattern: config.supporters.syncSchedule,
			timezone: "UTC",
			async run() {
				try {
					await runSupporterSync(env)
				} catch (err) {
					cronLog.error("supporter sync failed", { error: (err as Error).message })
				}
			},
		})
	)
	.onRequest(({ request, store }) => {
		const s = store as Record<string, unknown>
		s.__startTime = performance.now()
		s.__method = request.method
		s.__url = new URL(request.url).pathname
	})
	.onAfterResponse(({ request, store, set }) => {
		const s = store as Record<string, unknown>
		if (!s.__startTime || erroredRequests.has(request)) return
		const duration = (performance.now() - (s.__startTime as number)).toFixed(1)
		const status = typeof set.status === "number" ? set.status : 200
		if (status === 404) return // lyric misses are the normal result on the hottest routes
		const fields = {
			method: s.__method as string,
			path: s.__url as string,
			status,
			latency_ms: Number(duration),
		}
		const line = `${s.__method} ${s.__url} ${status} ${duration}ms`
		if (status >= 400) httpLog.warn(line, fields)
		else httpLog.info(line, fields)
	})
	.onError(({ code, error, request, store, set }) => {
		erroredRequests.add(request)
		const s = store as Record<string, unknown>
		const method = s.__method || request.method
		const url = s.__url || new URL(request.url).pathname
		const duration = s.__startTime
			? (performance.now() - (s.__startTime as number)).toFixed(1)
			: "?"

		if (code === "NOT_FOUND") {
			httpLog.warn(`${method} ${url} 404 ${duration}ms`)
			return { success: false, error: "Not Found" }
		}

		const status = typeof set.status === "number" ? set.status : 500
		const message = "message" in error ? error.message : String(error)
		httpLog.error(`${method} ${url} ${status} ${duration}ms`, {
			method: method as string,
			path: url as string,
			status,
			latency_ms: Number(duration),
			error: message,
			stack: "stack" in error ? error.stack : undefined,
		})
		return { success: false, error: "Internal Server Error" }
	})
	.get("/health", () => ({ status: "ok", timestamp: Date.now() }))
	.get(
		"/favicon.ico",
		() => new Response(null, { status: 301, headers: { location: "/logo.svg" } })
	)
	.use(compatRoutes(env))
	.use(artworkRoutes(env))
	.use(lyricsRoutes(env))
	.use(feedRoutes(env))
	.use(voteRoutes(env))
	.use(providerEntryRoutes(env))
	.use(rankingRoutes(env))
	.use(videoLinkRoutes(env))
	.use(revisionRoutes(env))
	.use(voteBotRoutes(env))
	.use(committeeBotRoutes(env))
	.use(councilRoutes(env))
	.use(reviewQueueRoutes(env))
	.use(reviewQueueBotRoutes(env))
	.use(revisionBotRoutes(env))
	.use(examRoutes(env))
	.use(requestRoutes(env))
	.use(leaderboardRoutes(env))
	.use(translateRoutes(env))
	.use(badgeRoutes(env))
	.use(avatarRoutes(env))
	.use(userRoutes(env))
	.use(notificationRoutes(env))
	.use(authRoutes(env))
	.use(identityRoutes(env))
	.use(linkStartRoutes(env))
	.use(linkRoutes(env))
	.use(migrationRoutes(env))
	.use(adminRoutes(env))
	.use(webhookRoutes(env))
	.use(supporterRoutes(env))
	.use(ogRoutes(env))
	.get("/*", async ({ request }) => {
		const { pathname } = new URL(request.url)
		if (SPA.indexHtml && !pathname.includes(".")) {
			return htmlDocument(await sharePage(env, request, SPA.indexHtml))
		}
		const response = serveSpa(pathname, SPA)
		if (!response) throw new NotFoundError()
		return response
	})
	.listen(Number.parseInt(process.env.PORT || "3000", 10))

const port = process.env.PORT || "3000"
log.info(`listening on port ${port}`)

startWatchdog()
const stopRefreshFlusher = startRefreshFlusher(env)
log.info("spa serving", {
	cwd: process.cwd(),
	spaDist: SPA.dist,
	indexHtmlLoaded: SPA.indexHtml !== null,
	assetsDirExists: existsSync(resolve(SPA.dist, "assets")),
})

backfillTextSearch(env)
	.then(({ updated }) => {
		if (updated > 0) log.info("text search backfill complete", { updated })
	})
	.catch((err) => log.error("text search backfill failed", { error: (err as Error).message }))

backfillCouncilEvents(env)
	.then((inserted) => {
		if (inserted > 0) log.info("council log backfill complete", { inserted })
	})
	.catch((err) => log.error("council log backfill failed", { error: (err as Error).message }))

backfillRevisions(env)
	.then(({ created, failed }) => {
		if (created + failed > 0) log.info("revision backfill complete", { created, failed })
	})
	.catch((err) => log.error("revision backfill failed", { error: (err as Error).message }))

backfillVideoLinks(env)
	.then(({ linked }) => {
		if (linked > 0) log.info("video links backfill complete", { linked })
	})
	.catch((err) => log.error("video links backfill failed", { error: (err as Error).message }))
	.then(() => backfillVideoIds(env))
	.then(({ repaired, deleted }) => {
		if (repaired + deleted > 0) log.info("video id backfill complete", { repaired, deleted })
	})
	.catch((err) => log.error("video id backfill failed", { error: (err as Error).message }))

backfillArtwork(env)
	.then(({ seeded }) => {
		if (seeded > 0) log.info("artwork backfill complete", { seeded })
	})
	.catch((err) => log.error("artwork backfill failed", { error: (err as Error).message }))

backfillArtworkFallbacks(env)
	.then(({ copied }) => {
		if (copied > 0) log.info("artwork fallback backfill complete", { copied })
	})
	.catch((err) => log.error("artwork fallback backfill failed", { error: (err as Error).message }))

prepareStanding(env)
	.then(() => evictContestedPrimaries(env))
	.then((evicted) => {
		if (evicted !== null) log.info("primary lookup caches evicted", { videos: evicted })
	})
	.catch((err) => log.error("standing refresh failed", { error: (err as Error).message }))

settleBans(env)
	.then((settled) => {
		if (settled > 0) log.info("ban settlement backfill complete", { settled })
	})
	.catch((err) => log.error("ban settlement backfill failed", { error: (err as Error).message }))

backfillVoteIntegrity(env)
	.then((result) => {
		if (result && result.strikes > 0) log.info("vote integrity backfill complete", result)
	})
	.catch((err) => log.error("vote integrity backfill failed", { error: (err as Error).message }))

backfillRivalStrikes(env)
	.then((strikes) => {
		if (strikes) log.info("rival strike backfill complete", { strikes })
	})
	.catch((err) => log.error("rival strike backfill failed", { error: (err as Error).message }))

backfillAvatarPresets(env)
	.then(({ seeded }) => {
		if (seeded > 0) log.info("avatar preset backfill complete", { seeded })
	})
	.catch((err) => log.error("avatar preset backfill failed", { error: (err as Error).message }))
	.finally(() =>
		refreshCatalogue(env).catch((err) =>
			log.error("avatar catalogue load failed", { error: (err as Error).message })
		)
	)

// A publish only refreshes the replica that served it, so every replica polls for the others.
setInterval(() => {
	refreshCatalogue(env).catch((err) =>
		log.error("avatar catalogue refresh failed", { error: (err as Error).message })
	)
}, config.avatar.catalogueRefreshMs).unref()

backfillSyncType(env)
	.then(({ scanned, changed }) => {
		if (changed > 0) log.info("sync_type backfill complete", { scanned, changed })
	})
	.catch((err) => log.error("sync_type backfill failed", { error: (err as Error).message }))

backfillFormatDetection(env)
	.then(({ scanned, changed }) => {
		if (changed > 0) log.info("format backfill complete", { scanned, changed })
	})
	.catch((err) => log.error("format backfill failed", { error: (err as Error).message }))

backfillLanguage(env)
	.then(({ scanned, updated }) => {
		if (scanned > 0) log.info("language backfill complete", { scanned, updated })
	})
	.catch((err) => log.error("language backfill failed", { error: (err as Error).message }))

backfillConfidence(env)
	.then(({ updated }) => {
		if (updated > 0) log.info("confidence backfill complete", { updated })
	})
	.catch((err) => log.error("confidence backfill failed", { error: (err as Error).message }))
	.then(() => backfillXp(env))
	.then(({ lyrics, fulfillments, firsts }) => {
		if (lyrics + fulfillments + firsts > 0)
			log.info("xp backfill complete", { lyrics, fulfillments, firsts })
	})
	.catch((err) => log.error("xp backfill failed", { error: (err as Error).message }))
	.then(() => backfillBadges(env))
	.then(({ evaluated, awarded }) => {
		if (awarded > 0) log.info("badge backfill complete", { evaluated, awarded })
	})
	.catch((err) => log.error("badge backfill failed", { error: (err as Error).message }))

backfillEffectiveVotes(env)
	.then(({ updated }) => {
		if (updated > 0) log.info("effective votes backfill complete", { updated })
	})
	.catch((err) => log.error("effective votes backfill failed", { error: (err as Error).message }))

backfillNorms(env)
	.then(({ scanned, updated }) => {
		if (updated > 0) log.info("norms backfill complete", { scanned, updated })
	})
	.catch((err) => log.error("norms backfill failed", { error: (err as Error).message }))

cleanupFulfilledRequests(env)
	.then(({ deleted }) => {
		if (deleted > 0) log.info("cleanup fulfilled requests complete", { deleted })
	})
	.catch((err) => log.error("cleanup fulfilled requests failed", { error: (err as Error).message }))

resyncVoteCounts(env)
	.then(({ repaired }) => {
		if (repaired > 0) log.info("vote count resync complete", { repaired })
	})
	.catch((err) => log.error("vote count resync failed", { error: (err as Error).message }))

process.on("unhandledRejection", (reason) => {
	const err = reason instanceof Error ? reason : new Error(String(reason))
	log.error("unhandled rejection", { error: err.message, stack: err.stack })
	flushLogs().finally(() => process.exit(1))
})

process.on("uncaughtException", (err) => {
	log.error("uncaught exception", { error: err.message, stack: err.stack })
	flushLogs().finally(() => process.exit(1))
})

const shutdown = async () => {
	log.info("shutting down")
	// The flush in flight still needs the pool and Redis to finish or requeue its batch.
	await stopRefreshFlusher().catch((err) =>
		log.error("refresh flusher stop failed", { error: (err as Error).message })
	)
	await Promise.allSettled([closePool(), closeRedis()])
	await flushLogs()
	process.exit(0)
}
process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)
