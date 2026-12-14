import { Logger } from "@/infra/logger"
import { resolveCaller } from "@/services/caller"
import type { Env } from "@/types"
import { ErrorCode, buildError } from "@/utils/errors"
import { endpointOf } from "@/utils/identity-v2"
import { bearerToken, getSession } from "@/utils/session"
import { SIGNED_PAYLOAD_RESERVED, verifySignedBody } from "@/utils/signed-body"
import { Elysia, status } from "elysia"

const log = new Logger("either-auth")

function liftActionFields(payload: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	for (const key of Object.keys(payload)) {
		if (!SIGNED_PAYLOAD_RESERVED.has(key)) {
			out[key] = payload[key]
		}
	}
	return out
}

export const eitherAuth = new Elysia({ name: "either-auth" }).derive(
	{ as: "scoped" },
	async (ctx) => {
		const env = (ctx as unknown as { env: Env }).env
		const bearer = bearerToken(ctx.headers.authorization)

		if (bearer !== null) {
			const record = await getSession(env, bearer)
			if (!record) {
				return status(401, buildError(ErrorCode.AUTH_REQUIRED))
			}
			const user = await resolveCaller(env, record.keyId, ctx.request, ctx.headers)
			log.debug("bearer authenticated", { keyId: record.keyId, userId: user.id })
			return {
				keyId: record.keyId,
				userId: user.id,
				body: (ctx.body ?? {}) as Record<string, unknown>,
			}
		}

		const rawBody = ctx.body
		if (rawBody === undefined || rawBody === null) {
			return status(401, buildError(ErrorCode.AUTH_REQUIRED))
		}
		const verified = await verifySignedBody(env, rawBody, endpointOf(ctx.request))
		if (!verified.ok) return status(verified.status, buildError(verified.code))

		const user = await resolveCaller(env, verified.keyId, ctx.request, ctx.headers)
		log.debug("authenticated", { keyId: verified.keyId, userId: user.id, v: verified.version })
		return {
			keyId: verified.keyId,
			userId: user.id,
			body: liftActionFields(verified.payload),
		}
	}
)
