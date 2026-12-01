import { config } from "@/config"
import { getUserBadges, setFeatured } from "@/db/badges"
import { getFulfillmentStatsBySubmitter } from "@/db/fulfillments"
import {
	decodeSubmissionCursor,
	encodeSubmissionCursor,
	getSubmissionsByUser,
	hasSubmissionForVideo,
} from "@/db/profile"
import { type ProfileSettingsChange, setProfileSettings } from "@/db/profile-settings"
import { resolveKeyIdByHandle } from "@/db/users"
import { resolveArtwork } from "@/services/artwork"
import type { Env } from "@/types"
import { eitherAuth } from "@/utils/either-auth"
import { ErrorCode, buildError } from "@/utils/errors"
import { readRateLimit } from "@/utils/read-rate-limit"
import { bearerKeyId } from "@/utils/session"
import { isVideoId } from "@/utils/video-id"
import { Elysia, t } from "elysia"

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 50

function parseProfileSettings(body: unknown): ProfileSettingsChange | null {
	if (!body || typeof body !== "object") return null
	const { banner, showDiscord } = body as { banner?: unknown; showDiscord?: unknown }
	if (banner !== undefined && banner !== null && !isVideoId(banner)) return null
	if (showDiscord !== undefined && typeof showDiscord !== "boolean") return null
	if (banner === undefined && showDiscord === undefined) return null
	return { banner, showDiscord }
}

function parseFeaturedKeys(body: unknown): string[] | null {
	if (!body || typeof body !== "object") return null
	const featured = (body as { featured?: unknown }).featured
	if (!Array.isArray(featured) || !featured.every((k) => typeof k === "string")) return null
	return featured
}

export const userRoutes = (env: Env) =>
	new Elysia({ prefix: "/users" })
		.decorate("env", env)
		.use(readRateLimit)
		.get(
			"/by-handle/:handle",
			async ({ params, env, status }) => {
				const keyId = await resolveKeyIdByHandle(env, params.handle)
				if (!keyId) return status(404, buildError(ErrorCode.NOT_FOUND))
				return { success: true, data: { keyId } }
			},
			{ params: t.Object({ handle: t.String({ pattern: "^[A-Za-z0-9_]{3,20}$" }) }) }
		)
		.get(
			"/:keyId/submissions",
			async ({ params, query, headers, env }) => {
				const limit = query.limit ?? DEFAULT_LIMIT
				const cursor = query.cursor ? decodeSubmissionCursor(query.cursor) : null
				const sort = query.sort ?? "newest"
				const search = query.q?.trim()

				const viewer = await bearerKeyId(env, headers.authorization)
				const rows = await getSubmissionsByUser(
					env,
					params.keyId,
					limit + 1,
					cursor,
					{ search: search ? search : undefined, syncType: query.syncType, sort },
					viewer === params.keyId
				)

				const hasMore = rows.length > limit
				const submissions = hasMore ? rows.slice(0, limit) : rows
				const data: {
					submissions: typeof submissions
					nextCursor?: string
				} = { submissions }
				if (hasMore) {
					const last = submissions[submissions.length - 1]
					data.nextCursor = encodeSubmissionCursor(last, sort)
				}

				return { success: true, data }
			},
			{
				params: t.Object({ keyId: t.String({ pattern: "^[0-9a-fA-F]{64}$" }) }),
				query: t.Object({
					limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_LIMIT })),
					cursor: t.Optional(t.String({ pattern: "^[0-9]+:[0-9]+$" })),
					q: t.Optional(t.String({ maxLength: 100 })),
					syncType: t.Optional(
						t.Union([t.Literal("richsync"), t.Literal("linesync"), t.Literal("plain")])
					),
					sort: t.Optional(
						t.Union([
							t.Literal("newest"),
							t.Literal("oldest"),
							t.Literal("most_votes"),
							t.Literal("least_votes"),
						])
					),
				}),
			}
		)
		.get(
			"/:keyId/stats",
			async ({ params, env, status }) => {
				const user = await env.DB.prepare("SELECT id FROM users WHERE key_id = ?")
					.bind(params.keyId)
					.first<{ id: number }>()
				if (!user) {
					return status(404, buildError(ErrorCode.NOT_FOUND))
				}
				const stats = await getFulfillmentStatsBySubmitter(env, user.id)
				return { success: true, data: stats }
			},
			{ params: t.Object({ keyId: t.String({ pattern: "^[0-9a-fA-F]{64}$" }) }) }
		)
		.get(
			"/:keyId/badges",
			async ({ params, env }) => ({
				success: true,
				data: await getUserBadges(env, params.keyId),
			}),
			{ params: t.Object({ keyId: t.String({ pattern: "^[0-9a-fA-F]{64}$" }) }) }
		)
		.use(eitherAuth)
		.put("/me/featured-badges", async ({ env, keyId, userId, body, status }) => {
			const { success } = await env.RATE_LIMITER.limit({ key: keyId })
			if (!success) return status(429, buildError(ErrorCode.RATE_LIMITED))

			const featured = parseFeaturedKeys(body)
			if (!featured) return status(400, buildError(ErrorCode.INVALID_FEATURED_BADGES))

			const result = await setFeatured(env, userId, featured)
			if (!result.ok) {
				const hint =
					result.reason === "over_cap"
						? `You can feature up to ${config.gamification.featured.maxSlots} badges. Remove some and try again.`
						: "You can only feature badges you've earned."
				return status(400, buildError(ErrorCode.INVALID_FEATURED_BADGES, { hint }))
			}
			return { success: true, data: result.gamification }
		})
		.put("/me/profile", async ({ env, keyId, body, status }) => {
			const { success } = await env.RATE_LIMITER.limit({
				key: `profile_write:${keyId}`,
				maxRequests: config.profile.write.maxRequests,
				windowSeconds: config.profile.write.windowSeconds,
			})
			if (!success) return status(429, buildError(ErrorCode.RATE_LIMITED))

			const change = parseProfileSettings(body)
			if (!change) return status(400, buildError(ErrorCode.INVALID_PROFILE_SETTINGS))
			if (change.banner) {
				if (!(await hasSubmissionForVideo(env, keyId, change.banner))) {
					return status(403, buildError(ErrorCode.SONG_NOT_SUBMITTED))
				}
				if (!(await resolveArtwork(env, change.banner))) {
					return status(409, buildError(ErrorCode.SONG_ARTWORK_UNAVAILABLE))
				}
			}
			const saved = await setProfileSettings(env, keyId, change)
			if (!saved) return status(404, buildError(ErrorCode.NOT_FOUND))
			return { success: true, data: saved }
		})
