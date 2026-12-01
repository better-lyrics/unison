import { Elysia, status } from "elysia"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"
import { getPublicKey, registerPublicKey } from "@/db/publicKeys"
import { getOrCreateUser } from "@/db/users"
import { buildError, ErrorCode } from "@/utils/errors"
import { verifySignature, isTimestampFresh, verifyKeyId } from "./crypto"
import { clientOrigin } from "./read-rate-limit"

const log = new Logger("auth")

interface SignedRequestPayload {
	timestamp: number
	nonce: string
	keyId: string
	[key: string]: unknown
}

interface SignedRequestBody {
	payload: SignedRequestPayload
	signature: string
	publicKey?: JsonWebKey
}

function isValidSignedBody(body: unknown): body is SignedRequestBody {
	if (!body || typeof body !== "object") return false
	const b = body as Record<string, unknown>

	if (!b.payload || typeof b.payload !== "object") return false
	if (typeof b.signature !== "string" || b.signature.length === 0) return false

	const p = b.payload as Record<string, unknown>
	if (typeof p.timestamp !== "number") return false
	if (typeof p.nonce !== "string" || p.nonce.length < 16) return false
	if (typeof p.keyId !== "string" || p.keyId.length !== 64) return false

	if (b.publicKey !== undefined) {
		if (typeof b.publicKey !== "object") return false
		const jwk = b.publicKey as Record<string, unknown>
		if (jwk.kty !== "EC" || jwk.crv !== "P-256") return false
		if (typeof jwk.x !== "string" || typeof jwk.y !== "string") return false
	}

	return true
}

export const signedRequest = new Elysia({ name: "signed-request" }).derive(
	{ as: "scoped" },
	async (ctx) => {
		const body = ctx.body
		const env = (ctx as unknown as { env: Env }).env

		if (!isValidSignedBody(body)) {
			log.warn("invalid signed request format")
			return status(400, buildError(ErrorCode.INVALID_SIGNED_BODY))
		}

		const { payload, signature, publicKey } = body

		if (!isTimestampFresh(payload.timestamp)) {
			log.warn("expired timestamp", { keyId: payload.keyId })
			return status(401, buildError(ErrorCode.TIMESTAMP_EXPIRED))
		}

		const nonceKey = `nonce:${payload.keyId}:${payload.nonce}`
		const claimed = await env.CACHE.setNX(nonceKey, "1", 300)
		if (!claimed) {
			log.warn("nonce replay attempt", { keyId: payload.keyId })
			return status(409, buildError(ErrorCode.NONCE_REPLAY))
		}

		let keyRecord = await getPublicKey(env, payload.keyId)

		if (!keyRecord) {
			if (!publicKey) {
				log.info("new key requires registration", { keyId: payload.keyId })
				return status(400, buildError(ErrorCode.PUBLIC_KEY_REQUIRED))
			}

			if (!(await verifyKeyId(payload.keyId, publicKey))) {
				log.warn("key ID mismatch", { keyId: payload.keyId })
				return status(403, buildError(ErrorCode.KEY_ID_MISMATCH))
			}

			keyRecord = await registerPublicKey(env, payload.keyId, publicKey)
			log.info("new public key registered", { keyId: payload.keyId })
		}

		const storedKey = JSON.parse(keyRecord.public_key) as JsonWebKey
		if (!(await verifySignature(payload, signature, storedKey))) {
			log.warn("invalid signature", { keyId: payload.keyId })
			return status(401, buildError(ErrorCode.INVALID_SIGNATURE))
		}

		const user = await getOrCreateUser(
			env,
			payload.keyId,
			clientOrigin(ctx.headers, env.EDGE_SHARED_SECRET)
		)
		log.debug("authenticated", { keyId: payload.keyId, userId: user.id })

		return {
			keyId: payload.keyId,
			userId: user.id,
			signedPayload: payload as Record<string, unknown>,
		}
	}
)
