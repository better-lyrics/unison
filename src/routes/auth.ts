import { config } from "@/config"
import { getCouncilRole } from "@/db/committee"
import { suggestStanding } from "@/db/suggest-standing"
import { clearNickname, getUserByKeyId, resolveIdentity, setNickname } from "@/db/users"
import type { Env } from "@/types"
import { signedRequest } from "@/utils/auth"
import { issueDeviceSession, rotateDeviceSession } from "@/utils/device-session"
import { eitherAuth } from "@/utils/either-auth"
import { isProfane } from "@/utils/profanity"
import { readRateLimit } from "@/utils/read-rate-limit"
import { bearerToken, createSession, deleteSession, getSession } from "@/utils/session"
import { Elysia, t } from "elysia"

const CHALLENGE_PREFIX = "challenge:"

async function sessionIdentity(env: Env, keyId: string) {
	const { displayName, avatarUrl } = await resolveIdentity(env, keyId)
	const council = await getCouncilRole(env, keyId)
	const user = await getUserByKeyId(env, keyId)
	const canSuggest = user ? (await suggestStanding(env, user.id)) !== "needs_lyric" : false
	return { keyId, displayName, avatarUrl, council, canSuggest }
}

function generateNonce(): string {
	const bytes = new Uint8Array(24)
	crypto.getRandomValues(bytes)
	let bin = ""
	for (const b of bytes) bin += String.fromCharCode(b)
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export const authRoutes = (env: Env) =>
	new Elysia({ prefix: "/auth" })
		.decorate("env", env)
		.use(readRateLimit)
		.get("/challenge", async ({ env }) => {
			const nonce = generateNonce()
			const ttl = config.auth.challenge.ttlSeconds
			await env.CACHE.put(`${CHALLENGE_PREFIX}${nonce}`, "1", { expirationTtl: ttl })
			const expiresAt = Math.floor(Date.now() / 1000) + ttl
			return { success: true, data: { nonce, expiresAt } }
		})
		.post(
			"/refresh",
			async ({ env, body, set }) => {
				set.headers["cache-control"] = "no-store"
				const data = await rotateDeviceSession(env, body.refreshToken)
				if (!data) {
					set.status = 401
					return { success: false, error: "INVALID_REFRESH" }
				}
				return { success: true, data }
			},
			{ body: t.Object({ refreshToken: t.String({ pattern: "^[A-Za-z0-9_-]{43}$" }) }) }
		)
		.post("/logout", async ({ env, headers, set }) => {
			const token = bearerToken(headers.authorization)
			if (!token) {
				set.status = 401
				return { success: false, error: "MISSING_TOKEN" }
			}
			await deleteSession(env, token)
			return { success: true, data: { revoked: true } }
		})
		.get("/me", async ({ env, headers, set }) => {
			const token = bearerToken(headers.authorization)
			if (!token) {
				set.status = 401
				return { success: false, error: "MISSING_TOKEN" }
			}
			const record = await getSession(env, token)
			if (!record) {
				set.status = 401
				return { success: false, error: "INVALID_TOKEN" }
			}
			return {
				success: true,
				data: {
					...(await sessionIdentity(env, record.keyId)),
					expiresAt: record.expiresAt,
				},
			}
		})
		.use(
			new Elysia()
				.decorate("env", env)
				.use(eitherAuth)
				.post("/nickname/check", async ({ env, keyId, body, set }) => {
					const { success } = await env.RATE_LIMITER.limit({
						key: `nickname_check:${keyId}`,
						maxRequests: config.auth.nickname.check.maxRequests,
						windowSeconds: config.auth.nickname.check.windowSeconds,
					})
					if (!success) {
						set.status = 429
						return { success: false, error: "RATE_LIMITED" }
					}

					const raw = (body as { nickname?: unknown }).nickname
					const name = typeof raw === "string" ? raw : ""
					if (!new RegExp(config.auth.nickname.pattern).test(name)) {
						return { success: true, data: { available: false, reason: "INVALID_FORMAT" } }
					}
					if (config.auth.nickname.reserved.has(name.toLowerCase())) {
						return { success: true, data: { available: false, reason: "RESERVED" } }
					}
					if (isProfane(name)) {
						return { success: true, data: { available: false, reason: "PROFANE" } }
					}

					const row = await env.DB.prepare("SELECT key_id FROM users WHERE nickname_lower = ?")
						.bind(name.toLowerCase())
						.first<{ key_id: string }>()

					if (!row) return { success: true, data: { available: true } }
					if (row.key_id === keyId) {
						return { success: true, data: { available: true, reason: "SELF" } }
					}
					return { success: true, data: { available: false, reason: "TAKEN" } }
				})
				.put("/nickname", async ({ env, keyId, body, set }) => {
					const { success } = await env.RATE_LIMITER.limit({
						key: `nickname_write:${keyId}`,
						maxRequests: config.auth.nickname.write.maxRequests,
						windowSeconds: config.auth.nickname.write.windowSeconds,
					})
					if (!success) {
						set.status = 429
						return { success: false, error: "RATE_LIMITED" }
					}

					const raw = (body as { nickname?: unknown }).nickname
					const nickname = typeof raw === "string" ? raw : ""
					if (!new RegExp(config.auth.nickname.pattern).test(nickname)) {
						set.status = 400
						return { success: false, error: "INVALID_FORMAT" }
					}
					if (config.auth.nickname.reserved.has(nickname.toLowerCase())) {
						set.status = 409
						return { success: false, error: "NICKNAME_RESERVED" }
					}
					if (isProfane(nickname)) {
						set.status = 409
						return { success: false, error: "NICKNAME_PROFANE" }
					}

					const result = await setNickname(env, keyId, nickname)
					if (!result.ok) {
						set.status = 409
						return { success: false, error: "NICKNAME_TAKEN" }
					}

					return {
						success: true,
						data: await sessionIdentity(env, keyId),
					}
				})
				.delete("/nickname", async ({ env, keyId, set }) => {
					const { success } = await env.RATE_LIMITER.limit({
						key: `nickname_write:${keyId}`,
						maxRequests: config.auth.nickname.write.maxRequests,
						windowSeconds: config.auth.nickname.write.windowSeconds,
					})
					if (!success) {
						set.status = 429
						return { success: false, error: "RATE_LIMITED" }
					}
					await clearNickname(env, keyId)
					return {
						success: true,
						data: await sessionIdentity(env, keyId),
					}
				})
				.post("/nickname/me", async ({ env, keyId }) => {
					return {
						success: true,
						data: await sessionIdentity(env, keyId),
					}
				})
		)
		.use(
			new Elysia()
				.decorate("env", env)
				.use(signedRequest)
				.post("/device", async ({ env, device, signedPayload, set }) => {
					set.headers["cache-control"] = "no-store"
					if (!device || !(await env.CACHE.getDel(CHALLENGE_PREFIX + signedPayload.nonce))) {
						set.status = 401
						return { success: false, error: "CHALLENGE_INVALID" }
					}
					const data = await issueDeviceSession(env, device)
					if (!data) {
						set.status = 403
						return { success: false, error: "DEVICE_DENIED" }
					}
					return { success: true, data }
				})
				.post("/session", async ({ env, keyId, signedPayload, headers, set, device }) => {
					if (device) {
						set.status = 400
						return { success: false, error: "USE_DEVICE_SESSION" }
					}
					const signedOrigin = signedPayload.origin
					const requestOrigin = headers.origin
					if (
						typeof signedOrigin !== "string" ||
						!requestOrigin ||
						requestOrigin !== signedOrigin
					) {
						set.status = 403
						return { success: false, error: "ORIGIN_MISMATCH" }
					}

					const challengeKey = `${CHALLENGE_PREFIX}${signedPayload.nonce}`
					const claimed = await env.CACHE.getDel(challengeKey)
					if (!claimed) {
						set.status = 401
						return { success: false, error: "CHALLENGE_INVALID" }
					}

					const session = await createSession(env, keyId)
					return {
						success: true,
						data: {
							sessionToken: session.token,
							expiresAt: session.expiresAt,
							...(await sessionIdentity(env, keyId)),
						},
					}
				})
		)
