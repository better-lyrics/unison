import { config } from "@/config"
import {
	type ProviderEntryRef,
	castProviderVote,
	removeProviderVote,
	submitProviderReport,
} from "@/db/provider-entries"
import { getRanking } from "@/db/rankings"
import { keyAccount } from "@/db/users"
import type { Env } from "@/types"
import { eitherAuth } from "@/utils/either-auth"
import { ErrorCode, buildError } from "@/utils/errors"
import {
	PROVIDER_REPORT_REASONS,
	type ProviderReportReason,
	isFingerprint,
	isRankingVideoId,
	isSourceKey,
	isSyncKind,
	isUnisonSourceKey,
	providerServesSync,
} from "@/utils/provider-ranking"
import { readRateLimit } from "@/utils/read-rate-limit"
import { bearerSession } from "@/utils/session"
import { VIDEO_ID_HINT } from "@/utils/video-id"
import { Elysia, t } from "elysia"

export const VOTING_DISABLED = {
	success: false,
	error: "provider_voting_disabled",
	code: "provider_voting_disabled",
} as const

type Fields = Record<string, unknown>

const asFields = (body: unknown): Fields =>
	body && typeof body === "object" ? (body as Fields) : {}

// Signed bodies are only normalised by eitherAuth, so these parsers stand in for a TypeBox schema.
export function parseEntryRef(body: unknown): ProviderEntryRef | null {
	const b = asFields(body)
	const { videoId, fingerprint, provider, syncType, lineCount } = b
	if (!isRankingVideoId(videoId) || !isFingerprint(fingerprint)) return null
	if (!isSourceKey(provider) || isUnisonSourceKey(provider) || !isSyncKind(syncType)) return null
	if (!providerServesSync(provider, syncType)) return null
	if (
		typeof lineCount !== "number" ||
		!Number.isInteger(lineCount) ||
		lineCount < 0 ||
		lineCount > config.providerRanking.maxLineCount
	) {
		return null
	}
	return { videoId, fingerprint, provider, syncType, lineCount }
}

function parseReport(
	body: unknown
): { reason: ProviderReportReason; details?: string } | "invalid-reason" | "details-too-long" {
	const { reason, details } = asFields(body)
	if (
		typeof reason !== "string" ||
		!(PROVIDER_REPORT_REASONS as readonly string[]).includes(reason)
	) {
		return "invalid-reason"
	}
	if (details === undefined || details === null) return { reason: reason as ProviderReportReason }
	if (typeof details !== "string") return "invalid-reason"
	if (details.length > config.validation.report.maxDetailsLength) return "details-too-long"
	return { reason: reason as ProviderReportReason, details }
}

const invalidEntry = () =>
	buildError(ErrorCode.INVALID_PAYLOAD, {
		hint: "Send videoId, a blf1 fingerprint, a known provider, its syncType and lineCount.",
	})

export const providerEntryRoutes = (env: Env) =>
	new Elysia({ prefix: "/provider-entries" })
		.decorate("env", env)
		.use(eitherAuth)
		.post("/vote", async ({ env, userId, keyId, body, status }) => {
			if (!config.providerRanking.providerVoting) return status(403, VOTING_DISABLED)

			const { success } = await env.RATE_LIMITER.limit({ key: keyId })
			if (!success) return status(429, buildError(ErrorCode.RATE_LIMITED))

			const ref = parseEntryRef(body)
			if (!ref) return status(400, invalidEntry())
			const vote = asFields(body).vote
			if (vote !== 1 && vote !== -1) return status(400, buildError(ErrorCode.INVALID_VOTE))

			const result = await castProviderVote(env, ref, userId, vote)
			const held = result.countsAt === null ? {} : { counted: false, countsAt: result.countsAt }
			return status(result.success ? 200 : 409, {
				success: result.success,
				code: result.code,
				data: { message: result.message, ...held },
			})
		})
		.delete("/vote", async ({ env, userId, keyId, body, status }) => {
			if (!config.providerRanking.providerVoting) return status(403, VOTING_DISABLED)

			const { success } = await env.RATE_LIMITER.limit({ key: keyId })
			if (!success) return status(429, buildError(ErrorCode.RATE_LIMITED))

			const { videoId, fingerprint } = asFields(body)
			if (!isRankingVideoId(videoId) || !isFingerprint(fingerprint)) {
				return status(400, invalidEntry())
			}

			const result = await removeProviderVote(env, videoId, fingerprint, userId)
			return status(result.success ? 200 : 404, {
				success: result.success,
				data: { message: result.message },
			})
		})
		.post("/report", async ({ env, userId, keyId, body, status }) => {
			if (!config.providerRanking.providerVoting) return status(403, VOTING_DISABLED)

			const { success } = await env.RATE_LIMITER.limit({ key: keyId })
			if (!success) return status(429, buildError(ErrorCode.RATE_LIMITED))

			const ref = parseEntryRef(body)
			if (!ref) return status(400, invalidEntry())
			const report = parseReport(body)
			if (report === "invalid-reason") {
				return status(400, buildError(ErrorCode.INVALID_REPORT_REASON))
			}
			if (report === "details-too-long") {
				return status(400, buildError(ErrorCode.REPORT_DETAILS_TOO_LONG))
			}

			const result = await submitProviderReport(env, ref, userId, report)
			return status(result.success ? 201 : 409, {
				success: result.success,
				data: { message: result.message },
			})
		})

export const rankingRoutes = (env: Env) =>
	new Elysia()
		.decorate("env", env)
		.use(readRateLimit)
		.get(
			"/rankings",
			async ({ query, headers, env, set, status }) => {
				if (!isRankingVideoId(query.v)) {
					return status(400, buildError(ErrorCode.INVALID_ID, { hint: VIDEO_ID_HINT }))
				}
				set.headers["cache-control"] = "no-store"
				// Key ids are public, so an unsigned x-key-id cannot read a key's votes: userVote needs a
				// session bearer, as the per-user parts of /lyrics do. A dead session is a 401 so the
				// extension renews it instead of silently losing the listener's votes.
				const { keyId, invalid } = await bearerSession(env, headers.authorization, "lyrics")
				if (invalid) return status(401, buildError(ErrorCode.SESSION_INVALID))
				const userId = keyId ? ((await keyAccount(env, keyId))?.id ?? null) : null
				return getRanking(env, query.v, userId)
			},
			{ query: t.Object({ v: t.Optional(t.String()) }) }
		)
