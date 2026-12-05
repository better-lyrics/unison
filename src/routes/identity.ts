import { config } from "@/config"
import { listDeviceKeys, listLiveRevocations } from "@/db/device-keys"
import { bindDevice, issuerPublicKeys, renewDevice, revokeDevice } from "@/services/identity"
import type { Env } from "@/types"
import { eitherAuth } from "@/utils/either-auth"
import { type ErrorCode, buildError } from "@/utils/errors"
import { endpointOf } from "@/utils/identity-v2"
import { clientOrigin, readRateLimit } from "@/utils/read-rate-limit"
import { verifySignedBody } from "@/utils/signed-body"
import { Elysia } from "elysia"

function failure(set: { status?: number | string }, status: number, code: ErrorCode) {
	set.status = status
	return buildError(code)
}

// docs/identity-v2.md
export const identityRoutes = (env: Env) =>
	new Elysia({ prefix: "/identity" })
		.decorate("env", env)
		.use(
			new Elysia()
				.decorate("env", env)
				.use(readRateLimit)
				.get("/issuers", ({ env }) => ({ success: true, data: { issuers: issuerPublicKeys(env) } }))
				.get("/revocations", async ({ env, set }) => {
					set.headers["cache-control"] = config.identity.revocationsCacheControl
					return {
						success: true,
						data: {
							revoked: await listLiveRevocations(env),
							p256DistrustAt: config.identity.p256DistrustAt,
						},
					}
				})
		)
		.post("/bind", async ({ env, body, headers, request, set }) => {
			const origin = clientOrigin(headers, env.EDGE_SHARED_SECRET)
			const result = await bindDevice(env, body, origin, endpointOf(request))
			if (!result.ok) return failure(set, result.status, result.code)
			return { success: true, data: result.data }
		})
		.post("/renew", async ({ env, body, request, set }) => {
			const verified = await verifySignedBody(env, body, endpointOf(request))
			if (!verified.ok) return failure(set, verified.status, verified.code)
			if (!verified.device || verified.payload.action !== "renew") {
				return failure(set, 400, "INVALID_SIGNED_BODY")
			}
			const result = await renewDevice(env, verified.device)
			if (!result.ok) return failure(set, result.status, result.code)
			return { success: true, data: { certificate: result.data } }
		})
		.post("/devices/revoke", async ({ env, body, request, set }) => {
			const verified = await verifySignedBody(env, body, endpointOf(request))
			if (!verified.ok) return failure(set, verified.status, verified.code)
			if (!verified.device || verified.payload.action !== "revoke") {
				return failure(set, 400, "INVALID_SIGNED_BODY")
			}
			const result = await revokeDevice(env, verified.device, verified.payload.target)
			if (!result.ok) return failure(set, result.status, result.code)
			return { success: true, data: result.data }
		})
		.use(
			new Elysia()
				.decorate("env", env)
				.use(eitherAuth)
				.post("/devices", async ({ env, keyId }) => {
					const keys = await listDeviceKeys(env, keyId)
					return {
						success: true,
						data: {
							devices: keys.map((k) => ({
								deviceKeyId: k.deviceKeyId,
								kind: k.kind,
								label: k.label,
								boundVia: k.boundVia,
								boundAt: k.boundAt * 1000,
								lastUsedAt: k.lastUsedAt === null ? null : k.lastUsedAt * 1000,
								revokedAt: k.revokedAt === null ? null : k.revokedAt * 1000,
							})),
						},
					}
				})
		)
