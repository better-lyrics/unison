import { config } from "@/config"
import { type DeviceKey, getDeviceKey, touchDeviceKey } from "@/db/device-keys"
import { getPublicKey, registerPublicKey } from "@/db/publicKeys"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"
import { isTimestampFresh, verifyKeyId, verifySignature } from "@/utils/crypto"
import { ErrorCode } from "@/utils/errors"
import {
	type Endpoint,
	claimsV2,
	distrusted,
	isForEndpoint,
	isV2Body,
	verifyHybrid,
} from "@/utils/identity-v2"

const log = new Logger("signed-body")

interface V1Payload {
	timestamp: number
	nonce: string
	keyId: string
	[key: string]: unknown
}

interface V1Body {
	payload: V1Payload
	signature: string
	publicKey?: JsonWebKey
}

export type SignedBodyResult =
	| {
			ok: true
			keyId: string
			payload: Record<string, unknown>
			version: 1 | 2
			device: DeviceKey | null
	  }
	| { ok: false; status: 400 | 401 | 403 | 409 | 426; code: ErrorCode }

/** Fields every signed payload carries. Routes see only the rest. */
export const SIGNED_PAYLOAD_RESERVED = new Set([
	"timestamp",
	"nonce",
	"keyId",
	"v",
	"deviceKeyId",
	"aud",
	"route",
])

export function isV1Body(body: unknown): body is V1Body {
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

async function claimNonce(env: Env, keyId: string, nonce: string): Promise<boolean> {
	return env.CACHE.setNX(`nonce:${keyId}:${nonce}`, "1", 300)
}

/** Checks a v1 P-256 signature, registering the key on first use. Used by v1 writes and P-256 vouchers. */
export async function verifyP256(
	env: Env,
	keyId: string,
	payload: object,
	signature: string,
	publicKey: JsonWebKey | undefined
): Promise<{ ok: true } | { ok: false; status: 400 | 401 | 403; code: ErrorCode }> {
	let keyRecord = await getPublicKey(env, keyId)
	if (!keyRecord) {
		if (!publicKey) {
			log.info("new key requires registration", { keyId })
			return { ok: false, status: 400, code: ErrorCode.PUBLIC_KEY_REQUIRED }
		}
		if (!(await verifyKeyId(keyId, publicKey))) {
			log.warn("key ID mismatch", { keyId })
			return { ok: false, status: 403, code: ErrorCode.KEY_ID_MISMATCH }
		}
		keyRecord = await registerPublicKey(env, keyId, publicKey)
		log.info("new public key registered", { keyId })
	}

	const storedKey = JSON.parse(keyRecord.public_key) as JsonWebKey
	if (!(await verifySignature(payload, signature, storedKey))) {
		log.warn("invalid signature", { keyId })
		return { ok: false, status: 401, code: ErrorCode.INVALID_SIGNATURE }
	}
	return { ok: true }
}

async function verifyV1(env: Env, body: unknown): Promise<SignedBodyResult> {
	if (!isV1Body(body)) {
		log.warn("invalid signed request format")
		return { ok: false, status: 400, code: ErrorCode.INVALID_SIGNED_BODY }
	}
	if (!config.identity.v1Writes) {
		return { ok: false, status: 426, code: ErrorCode.CLIENT_UPGRADE_REQUIRED }
	}
	const { payload, signature, publicKey } = body
	if (!isTimestampFresh(payload.timestamp)) {
		log.warn("expired timestamp", { keyId: payload.keyId })
		return { ok: false, status: 401, code: ErrorCode.TIMESTAMP_EXPIRED }
	}
	if (!(await claimNonce(env, payload.keyId, payload.nonce))) {
		log.warn("nonce replay attempt", { keyId: payload.keyId })
		return { ok: false, status: 409, code: ErrorCode.NONCE_REPLAY }
	}
	const verified = await verifyP256(env, payload.keyId, payload, signature, publicKey)
	if (!verified.ok) return verified
	return { ok: true, keyId: payload.keyId, payload, version: 1, device: null }
}

async function verifyV2(env: Env, body: unknown, endpoint: Endpoint): Promise<SignedBodyResult> {
	if (!isV2Body(body)) {
		log.warn("invalid v2 signed request format")
		return { ok: false, status: 400, code: ErrorCode.INVALID_SIGNED_BODY }
	}
	const { payload, ecSignature, pqSignature } = body
	if (!isForEndpoint(payload, config.identity.audience, endpoint)) {
		log.warn("v2 body signed for another endpoint", { keyId: payload.keyId, route: payload.route })
		return { ok: false, status: 401, code: ErrorCode.WRONG_ENDPOINT }
	}
	if (!isTimestampFresh(payload.timestamp)) {
		return { ok: false, status: 401, code: ErrorCode.TIMESTAMP_EXPIRED }
	}
	if (!(await claimNonce(env, payload.keyId, payload.nonce))) {
		log.warn("nonce replay attempt", { keyId: payload.keyId })
		return { ok: false, status: 409, code: ErrorCode.NONCE_REPLAY }
	}

	const device = await getDeviceKey(env, payload.deviceKeyId)
	if (!device || device.keyId !== payload.keyId) {
		return { ok: false, status: 401, code: ErrorCode.DEVICE_UNKNOWN }
	}
	if (device.revokedAt !== null) {
		log.warn("revoked device key used", { keyId: device.keyId, deviceKeyId: device.deviceKeyId })
		return { ok: false, status: 403, code: ErrorCode.DEVICE_REVOKED }
	}
	if (distrusted(p256BoundAtMs(device), config.identity.p256DistrustAt)) {
		return { ok: false, status: 403, code: ErrorCode.DEVICE_DISTRUSTED }
	}
	if (!(await verifyHybrid(payload, ecSignature, pqSignature, device))) {
		log.warn("invalid v2 signature", { keyId: device.keyId, deviceKeyId: device.deviceKeyId })
		return { ok: false, status: 401, code: ErrorCode.INVALID_SIGNATURE }
	}

	touchDeviceKey(env, device.deviceKeyId).catch((err) =>
		log.error("device key touch failed", { error: String(err) })
	)
	return { ok: true, keyId: device.keyId, payload, version: 2, device }
}

export function p256BoundAtMs(device: DeviceKey): number | null {
	return device.p256BoundAt === null ? null : device.p256BoundAt * 1000
}

/**
 * The one check for signed bodies, v1 and v2. A body that claims v2 never falls back to v1, and must
 * name this service and the route it was sent to. Export keys pass only where the caller asks for
 * them: they can't sign ordinary writes.
 */
export async function verifySignedBody(
	env: Env,
	body: unknown,
	endpoint: Endpoint,
	options: { allowExportKeys?: boolean } = {}
): Promise<SignedBodyResult> {
	const result = claimsV2(body) ? await verifyV2(env, body, endpoint) : await verifyV1(env, body)
	if (result.ok && result.device?.kind === "export" && !options.allowExportKeys) {
		return { ok: false, status: 403, code: ErrorCode.EXPORT_KEY_NOT_ALLOWED }
	}
	if (result.ok) countSignatureVersion(env, result.version)
	return result
}

function countSignatureVersion(env: Env, version: 1 | 2): void {
	if (typeof env.CACHE.incr !== "function") return
	const day = new Date().toISOString().slice(0, 10)
	void env.CACHE.incr(`metrics:signed:v${version}:${day}`, 8 * 24 * 60 * 60)
}
