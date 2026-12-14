import { config } from "@/config"
import {
	type DeviceKey,
	type DeviceKind,
	countActive,
	getDeviceKey,
	hasDeviceKeys,
	insertDeviceKey,
	lockIdentity,
	recordCertificate,
	revokeDeviceKey,
} from "@/db/device-keys"
import { getPublicKey } from "@/db/publicKeys"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"
import { isTimestampFresh } from "@/utils/crypto"
import { ErrorCode } from "@/utils/errors"
import { hmacSha256Hex } from "@/utils/hash"
import {
	type BoundVia,
	type Certificate,
	type EcPublicJwk,
	type Endpoint,
	type IssuerKey,
	type V2SignedBody,
	bytesToBase64,
	deviceKeyIdOf,
	distrusted,
	isEcPublicJwk,
	isForEndpoint,
	isKeyId,
	isPqPublicKey,
	isV2Body,
	signCertificate,
	verifyHybrid,
} from "@/utils/identity-v2"
import type { ClientOrigin } from "@/utils/read-rate-limit"
import { p256BoundAtMs, verifyP256 } from "@/utils/signed-body"

const log = new Logger("identity")

type Failure = { ok: false; status: 400 | 401 | 403 | 404 | 409 | 410 | 429 | 503; code: ErrorCode }
type Result<T> = { ok: true; data: T } | Failure

const fail = (status: Failure["status"], code: ErrorCode): Failure => ({ ok: false, status, code })

type Via = Exclude<BoundVia, "admin">
const VIAS: readonly Via[] = ["p256", "new", "device", "export"]
const KINDS: readonly DeviceKind[] = ["device", "export"]

interface BindPayload {
	action: "bind"
	v: 2
	timestamp: number
	nonce: string
	keyId: string
	deviceKeyId: string
	kind: DeviceKind
	label?: string
	ecPublicKey: EcPublicJwk
	pqPublicKey: string
	via: Via
	voucherKeyId?: string
}

// Control and bidi-override characters: labels are shown in device lists and admin tools.
const LABEL_FORBIDDEN = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u

function isLabel(value: unknown): boolean {
	return (
		typeof value === "string" &&
		value.length <= config.identity.labelMaxLength &&
		!LABEL_FORBIDDEN.test(value)
	)
}

function parseBindPayload(body: V2SignedBody): BindPayload | null {
	const p = body.payload
	if (p.action !== "bind") return null
	if (!KINDS.includes(p.kind as DeviceKind)) return null
	if (!VIAS.includes(p.via as Via)) return null
	if (p.label !== undefined && !isLabel(p.label)) return null
	if (!isEcPublicJwk(p.ecPublicKey) || !isPqPublicKey(p.pqPublicKey)) return null
	const vouchedByKey = p.via === "device" || p.via === "export"
	if (vouchedByKey !== isKeyId(p.voucherKeyId)) return null
	return p as unknown as BindPayload
}

function bannedAt(env: Env, keyId: string): Promise<{ banned_at: number | null } | null> {
	return env.DB.prepare("SELECT banned_at FROM users WHERE key_id = ?")
		.bind(keyId)
		.first<{ banned_at: number | null }>()
}

async function isBanned(env: Env, keyId: string): Promise<boolean> {
	return ((await bannedAt(env, keyId))?.banned_at ?? null) !== null
}

export function issuerPublicKeys(
	env: Env
): { id: string; pqPublicKey: string; ecPublicKey: EcPublicJwk }[] {
	const issuer = env.IDENTITY_ISSUER
	if (!issuer) return []
	return [
		{
			id: issuer.id,
			pqPublicKey: bytesToBase64(issuer.pqPublicKey),
			ecPublicKey: issuer.ecPublicKey,
		},
	]
}

async function issueCertificate(
	env: Env,
	issuer: IssuerKey,
	device: DeviceKey
): Promise<Certificate> {
	const issuedAt = Date.now()
	const notAfter = issuedAt + config.identity.certTtlMs
	const certificate = await signCertificate(
		{
			v: 2,
			keyId: device.keyId,
			deviceKeyId: device.deviceKeyId,
			ecPublicKey: device.ecPublicKey,
			pqPublicKey: device.pqPublicKey,
			boundVia: device.boundVia,
			boundAt: device.boundAt * 1000,
			p256BoundAt: p256BoundAtMs(device),
			issuedAt,
			notAfter,
			issuer: issuer.id,
		},
		issuer
	)
	await recordCertificate(env, device.deviceKeyId, Math.ceil(notAfter / 1000))
	return certificate
}

/**
 * Checks who vouches for the new key. On success, returns the p256BoundAt the new key inherits:
 * now for a P-256 voucher, the voucher's own for a device or export key, null for a new identity.
 */
async function checkVoucher(
	env: Env,
	body: V2SignedBody,
	p: BindPayload,
	nowSec: number
): Promise<Failure | { p256BoundAt: number | null }> {
	const voucher = (body as unknown as { voucher?: unknown }).voucher
	const v = (voucher && typeof voucher === "object" ? voucher : {}) as Record<string, unknown>

	if (p.via === "new") {
		if (p.kind !== "device" || p.keyId !== p.deviceKeyId) {
			return fail(400, ErrorCode.INVALID_SIGNED_BODY)
		}
		// A repeat bind of the first device: the transaction re-issues its certificate.
		if ((await getDeviceKey(env, p.deviceKeyId))?.keyId === p.keyId) return { p256BoundAt: null }
		const taken =
			(await getPublicKey(env, p.keyId)) !== null ||
			(await bannedAt(env, p.keyId)) !== null ||
			(await hasDeviceKeys(env, p.keyId))
		return taken ? fail(409, ErrorCode.IDENTITY_EXISTS) : { p256BoundAt: null }
	}

	if (p.via === "p256") {
		const distrustAt = config.identity.p256DistrustAt
		if (!config.identity.p256Migration || (distrustAt !== null && Date.now() >= distrustAt)) {
			return fail(410, ErrorCode.P256_MIGRATION_CLOSED)
		}
		if (p.kind !== "device" || typeof v.signature !== "string") {
			return fail(400, ErrorCode.INVALID_SIGNED_BODY)
		}
		const publicKey = v.publicKey && typeof v.publicKey === "object" ? v.publicKey : undefined
		const verified = await verifyP256(
			env,
			p.keyId,
			body.payload,
			v.signature,
			publicKey as JsonWebKey | undefined
		)
		if (verified.ok) return { p256BoundAt: nowSec }
		return verified.code === ErrorCode.INVALID_SIGNATURE
			? fail(403, ErrorCode.VOUCHER_INVALID)
			: fail(verified.status, verified.code)
	}

	const voucherKey = await getDeviceKey(env, p.voucherKeyId as string)
	const usable =
		voucherKey !== null &&
		voucherKey.keyId === p.keyId &&
		voucherKey.kind === p.via &&
		voucherKey.revokedAt === null &&
		!distrusted(p256BoundAtMs(voucherKey), config.identity.p256DistrustAt) &&
		(p.via === "device" || p.kind === "device")
	if (!usable || typeof v.ecSignature !== "string" || typeof v.pqSignature !== "string") {
		return fail(403, ErrorCode.VOUCHER_INVALID)
	}
	if (!(await verifyHybrid(body.payload, v.ecSignature, v.pqSignature, voucherKey))) {
		return fail(403, ErrorCode.VOUCHER_INVALID)
	}
	return { p256BoundAt: voucherKey.p256BoundAt }
}

/**
 * Binds a device or export key to an identity. The new key proves possession by signing the
 * payload; the voucher (the P-256 key, or an active key of the identity) proves the identity agrees.
 * Binding the same key again only issues a fresh certificate.
 */
export async function bindDevice(
	env: Env,
	body: unknown,
	origin: ClientOrigin,
	endpoint: Endpoint
): Promise<Result<{ deviceKeyId: string; kind: DeviceKind; certificate?: Certificate }>> {
	const issuer = env.IDENTITY_ISSUER
	if (!issuer && !env.STORE_JWT_PRIVATE_KEY) return fail(503, ErrorCode.ISSUER_UNAVAILABLE)
	if (!isV2Body(body)) return fail(400, ErrorCode.INVALID_SIGNED_BODY)
	const perIp = await env.RATE_LIMITER.limit({
		key: `identity_bind_ip:${origin.ip}`,
		...config.identity.bindPerIp,
	})
	if (!perIp.success) return fail(429, ErrorCode.RATE_LIMITED)
	const p = parseBindPayload(body)
	if (!p) return fail(400, ErrorCode.INVALID_SIGNED_BODY)
	if (!isForEndpoint(body.payload, config.identity.audience, endpoint)) {
		return fail(401, ErrorCode.WRONG_ENDPOINT)
	}

	if ((await deviceKeyIdOf(p.ecPublicKey, p.pqPublicKey)) !== p.deviceKeyId) {
		return fail(400, ErrorCode.KEY_ID_MISMATCH)
	}
	if (!isTimestampFresh(p.timestamp)) return fail(401, ErrorCode.TIMESTAMP_EXPIRED)
	if (!(await env.CACHE.setNX(`nonce:${p.keyId}:${p.nonce}`, "1", 300))) {
		return fail(409, ErrorCode.NONCE_REPLAY)
	}
	if (!(await verifyHybrid(body.payload, body.ecSignature, body.pqSignature, p))) {
		return fail(401, ErrorCode.INVALID_SIGNATURE)
	}
	const nowSec = Math.floor(Date.now() / 1000)
	const vouched = await checkVoucher(env, body, p, nowSec)
	if ("ok" in vouched) {
		log.warn("bind refused", { keyId: p.keyId, via: p.via, code: vouched.code })
		return vouched
	}

	const { success } = await env.RATE_LIMITER.limit({
		key: `identity_bind:${p.keyId}`,
		...config.identity.bind,
	})
	if (!success) return fail(429, ErrorCode.RATE_LIMITED)
	if (await isBanned(env, p.keyId)) return fail(403, ErrorCode.IDENTITY_BANNED)

	const salt = env.KEY_ORIGIN_SALT
	const ipHash = salt && origin.ip !== "unknown" ? hmacSha256Hex(salt, origin.ip) : null

	const bound = await env.DB.transaction(async (tx): Promise<Result<DeviceKey>> => {
		const db = { DB: tx }
		await lockIdentity(tx, p.keyId)
		const existing = await getDeviceKey(db, p.deviceKeyId)
		if (existing) {
			if (existing.keyId !== p.keyId) return fail(409, ErrorCode.DEVICE_KEY_TAKEN)
			if (existing.revokedAt !== null) return fail(403, ErrorCode.DEVICE_REVOKED)
			return { ok: true, data: existing }
		}
		if (p.via === "new" && (await hasDeviceKeys(db, p.keyId))) {
			return fail(409, ErrorCode.IDENTITY_EXISTS)
		}
		const certTtlSec = config.identity.certTtlMs / 1000
		if ((await countActive(db, p.keyId, p.kind, certTtlSec)) >= config.identity.maxActive[p.kind]) {
			return fail(409, ErrorCode.DEVICE_LIMIT)
		}
		await insertDeviceKey(db, {
			deviceKeyId: p.deviceKeyId,
			keyId: p.keyId,
			kind: p.kind,
			label: p.label ?? null,
			ecPublicKey: { kty: "EC", crv: "P-384", x: p.ecPublicKey.x, y: p.ecPublicKey.y },
			pqPublicKey: p.pqPublicKey,
			boundVia: p.via,
			vouchedBy: p.via === "p256" ? p.keyId : (p.voucherKeyId ?? null),
			boundAt: nowSec,
			p256BoundAt: vouched.p256BoundAt,
			ipHash,
			asn: origin.asn,
		})
		const inserted = await getDeviceKey(db, p.deviceKeyId)
		if (!inserted) throw new Error("device key vanished after insert")
		return { ok: true, data: inserted }
	})
	if (!bound.ok) return bound

	const device = bound.data
	log.info("device key bound", { keyId: device.keyId, via: device.boundVia, kind: device.kind })
	if (!issuer || device.kind === "export")
		return { ok: true, data: { deviceKeyId: device.deviceKeyId, kind: device.kind } }
	return {
		ok: true,
		data: {
			deviceKeyId: device.deviceKeyId,
			kind: device.kind,
			certificate: await issueCertificate(env, issuer, device),
		},
	}
}

/** Re-issues from Unison's record, never from the old certificate, so expired ones renew too. */
export async function renewDevice(env: Env, device: DeviceKey): Promise<Result<Certificate>> {
	const issuer = env.IDENTITY_ISSUER
	if (!issuer) return fail(503, ErrorCode.ISSUER_UNAVAILABLE)
	if (device.kind !== "device") return fail(403, ErrorCode.EXPORT_KEY_NOT_ALLOWED)
	const { success } = await env.RATE_LIMITER.limit({
		key: `identity_renew:${device.deviceKeyId}`,
		...config.identity.renew,
	})
	if (!success) return fail(429, ErrorCode.RATE_LIMITED)
	if (await isBanned(env, device.keyId)) return fail(403, ErrorCode.IDENTITY_BANNED)
	return { ok: true, data: await issueCertificate(env, issuer, device) }
}

export async function revokeDevice(
	env: Env,
	caller: DeviceKey,
	target: unknown
): Promise<Result<{ revoked: string }>> {
	if (!isKeyId(target)) return fail(400, ErrorCode.INVALID_PAYLOAD)
	if (target === caller.deviceKeyId) return fail(400, ErrorCode.CANNOT_REVOKE_SELF)
	if (!(await revokeDeviceKey(env, caller.keyId, target, caller.deviceKeyId))) {
		return fail(404, ErrorCode.NOT_FOUND)
	}
	log.info("device key revoked", { keyId: caller.keyId, by: caller.deviceKeyId, target })
	return { ok: true, data: { revoked: target } }
}
