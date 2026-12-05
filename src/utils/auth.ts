import { Logger } from "@/infra/logger"
import { resolveCaller } from "@/services/caller"
import type { Env } from "@/types"
import { buildError } from "@/utils/errors"
import { endpointOf } from "@/utils/identity-v2"
import { verifySignedBody } from "@/utils/signed-body"
import { Elysia, status } from "elysia"

const log = new Logger("auth")

export const signedRequest = new Elysia({ name: "signed-request" }).derive(
	{ as: "scoped" },
	async (ctx) => {
		const env = (ctx as unknown as { env: Env }).env

		const verified = await verifySignedBody(env, ctx.body, endpointOf(ctx.request))
		if (!verified.ok) return status(verified.status, buildError(verified.code))

		const user = await resolveCaller(env, verified.keyId, ctx.request, ctx.headers)
		log.debug("authenticated", { keyId: verified.keyId, userId: user.id, v: verified.version })

		return {
			keyId: verified.keyId,
			userId: user.id,
			signedPayload: verified.payload,
			device: verified.device,
		}
	}
)
