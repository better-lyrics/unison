import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js"
import { canonicalJson } from "./crypto"

export const REQUEST_CONTEXT = "better-lyrics/v2/request"
export const CERT_CONTEXT = "better-lyrics/v2/cert"

const EC_PARAMS = { name: "ECDSA", namedCurve: "P-384" } as const
const EC_SIGN_PARAMS = { name: "ECDSA", hash: "SHA-384" } as const
const EC_SIGNATURE_BYTES = 96
const EC_COORD_CHARS = 64
const PQ_PUBLIC_KEY_BYTES = ml_dsa65.lengths.publicKey ?? 1952
const PQ_SIGNATURE_BYTES = ml_dsa65.lengths.signature ?? 3309
const KEY_ID_PATTERN = /^[0-9a-f]{64}$/

export type BoundVia = "p256" | "new" | "device" | "export" | "admin"
export const BOUND_VIA: readonly BoundVia[] = ["p256", "new", "device", "export", "admin"]

export interface EcPublicJwk {
	kty: "EC"
	crv: "P-384"
	x: string
	y: string
}

export interface CertBody {
	v: 2
	keyId: string
	deviceKeyId: string
	ecPublicKey: EcPublicJwk
	pqPublicKey: string
	boundVia: BoundVia
	boundAt: number
	issuedAt: number
	notAfter: number
	issuer: string
}

export interface Certificate {
	cert: CertBody
	signature: string
}

export interface V2Payload {
	v: 2
	timestamp: number
	nonce: string
	keyId: string
	deviceKeyId: string
	[key: string]: unknown
}

export interface V2SignedBody {
	payload: V2Payload
	ecSignature: string
	pqSignature: string
	certificate?: unknown
}

const encoder = new TextEncoder()

export function base64ToBytes(base64: string): Uint8Array {
	const binary = atob(base64)
	const bytes = new Uint8Array(binary.length)
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
	return bytes
}

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = ""
	for (const b of bytes) binary += String.fromCharCode(b)
	return btoa(binary)
}

function bytesToHex(bytes: ArrayBuffer): string {
	return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("")
}

function decodedLength(base64: string): number | null {
	try {
		return base64ToBytes(base64).length
	} catch {
		return null
	}
}

export function isKeyId(value: unknown): value is string {
	return typeof value === "string" && KEY_ID_PATTERN.test(value)
}

export function isEcPublicJwk(value: unknown): value is EcPublicJwk {
	if (!value || typeof value !== "object") return false
	const jwk = value as Record<string, unknown>
	return (
		jwk.kty === "EC" &&
		jwk.crv === "P-384" &&
		typeof jwk.x === "string" &&
		jwk.x.length === EC_COORD_CHARS &&
		typeof jwk.y === "string" &&
		jwk.y.length === EC_COORD_CHARS &&
		jwk.d === undefined
	)
}

export function isPqPublicKey(value: unknown): value is string {
	return typeof value === "string" && decodedLength(value) === PQ_PUBLIC_KEY_BYTES
}

function normalizeEc(jwk: EcPublicJwk): EcPublicJwk {
	return { kty: "EC", crv: "P-384", x: jwk.x, y: jwk.y }
}

/** The SHA-256 of the device's two public keys. A new identity's keyId is its first device's. */
export async function deviceKeyIdOf(
	ecPublicKey: EcPublicJwk,
	pqPublicKey: string
): Promise<string> {
	const canonical = canonicalJson({ ec: normalizeEc(ecPublicKey), pq: pqPublicKey })
	return bytesToHex(await crypto.subtle.digest("SHA-256", encoder.encode(canonical)))
}

export function isV2Body(body: unknown): body is V2SignedBody {
	if (!body || typeof body !== "object") return false
	const b = body as Record<string, unknown>
	if (!b.payload || typeof b.payload !== "object") return false
	const p = b.payload as Record<string, unknown>
	if (p.v !== 2) return false
	if (typeof p.timestamp !== "number") return false
	if (typeof p.nonce !== "string" || p.nonce.length < 16) return false
	if (!isKeyId(p.keyId) || !isKeyId(p.deviceKeyId)) return false
	return typeof b.ecSignature === "string" && typeof b.pqSignature === "string"
}

/** Whether a body claims v2. A v2 claim never falls back to v1 checks, so it cannot be downgraded. */
export function claimsV2(body: unknown): boolean {
	if (!body || typeof body !== "object") return false
	const payload = (body as Record<string, unknown>).payload
	return !!payload && typeof payload === "object" && (payload as Record<string, unknown>).v === 2
}

async function verifyEc(
	message: Uint8Array,
	signature: string,
	jwk: EcPublicJwk
): Promise<boolean> {
	try {
		const sig = base64ToBytes(signature)
		if (sig.length !== EC_SIGNATURE_BYTES) return false
		const key = await crypto.subtle.importKey("jwk", normalizeEc(jwk), EC_PARAMS, false, ["verify"])
		return await crypto.subtle.verify(EC_SIGN_PARAMS, key, sig, message)
	} catch {
		return false
	}
}

function verifyPq(message: Uint8Array, signature: string, publicKey: string, context: string) {
	try {
		const sig = base64ToBytes(signature)
		if (sig.length !== PQ_SIGNATURE_BYTES) return false
		return ml_dsa65.verify(sig, message, base64ToBytes(publicKey), {
			context: encoder.encode(context),
		})
	} catch {
		return false
	}
}

/** Both halves must pass. The P-384 check runs first because it is cheaper. */
export async function verifyHybrid(
	payload: object,
	ecSignature: string,
	pqSignature: string,
	key: { ecPublicKey: EcPublicJwk; pqPublicKey: string }
): Promise<boolean> {
	const message = encoder.encode(canonicalJson(payload))
	if (!(await verifyEc(message, ecSignature, key.ecPublicKey))) return false
	return verifyPq(message, pqSignature, key.pqPublicKey, REQUEST_CONTEXT)
}

export interface IssuerKey {
	id: string
	secretKey: Uint8Array
	publicKey: Uint8Array
}

export function issuerFromSeed(id: string, seed: Uint8Array): IssuerKey {
	if (seed.length !== 32) throw new Error("issuer seed must be 32 bytes")
	const { secretKey, publicKey } = ml_dsa65.keygen(seed)
	return { id, secretKey, publicKey }
}

export function signCertificate(cert: CertBody, issuer: IssuerKey): Certificate {
	const signature = ml_dsa65.sign(encoder.encode(canonicalJson(cert)), issuer.secretKey, {
		context: encoder.encode(CERT_CONTEXT),
	})
	return { cert, signature: bytesToBase64(signature) }
}

export function isCertBody(value: unknown): value is CertBody {
	if (!value || typeof value !== "object") return false
	const c = value as Record<string, unknown>
	return (
		c.v === 2 &&
		isKeyId(c.keyId) &&
		isKeyId(c.deviceKeyId) &&
		isEcPublicJwk(c.ecPublicKey) &&
		isPqPublicKey(c.pqPublicKey) &&
		BOUND_VIA.includes(c.boundVia as BoundVia) &&
		Number.isSafeInteger(c.boundAt) &&
		Number.isSafeInteger(c.issuedAt) &&
		Number.isSafeInteger(c.notAfter) &&
		typeof c.issuer === "string"
	)
}

export type CertProblem = "CERT_INVALID" | "CERT_EXPIRED" | "CERT_DISTRUSTED"

/**
 * Checks what a verifier without Unison's database can check: the issuer signature, that the
 * deviceKeyId matches the keys, expiry and the P-256 date rule. Revocation is the caller's job.
 */
export async function checkCertificate(
	value: unknown,
	issuers: ReadonlyMap<string, Uint8Array>,
	now: number,
	p256DistrustAt: number | null
): Promise<{ ok: true; cert: CertBody } | { ok: false; problem: CertProblem }> {
	if (!value || typeof value !== "object") return { ok: false, problem: "CERT_INVALID" }
	const { cert, signature } = value as Record<string, unknown>
	if (!isCertBody(cert) || typeof signature !== "string") {
		return { ok: false, problem: "CERT_INVALID" }
	}
	const issuerKey = issuers.get(cert.issuer)
	if (!issuerKey) return { ok: false, problem: "CERT_INVALID" }
	let valid = false
	try {
		valid = ml_dsa65.verify(
			base64ToBytes(signature),
			encoder.encode(canonicalJson(cert)),
			issuerKey,
			{
				context: encoder.encode(CERT_CONTEXT),
			}
		)
	} catch {
		valid = false
	}
	if (!valid) return { ok: false, problem: "CERT_INVALID" }
	if ((await deviceKeyIdOf(cert.ecPublicKey, cert.pqPublicKey)) !== cert.deviceKeyId) {
		return { ok: false, problem: "CERT_INVALID" }
	}
	if (distrusted(cert.boundVia, cert.boundAt, p256DistrustAt)) {
		return { ok: false, problem: "CERT_DISTRUSTED" }
	}
	if (now > cert.notAfter) return { ok: false, problem: "CERT_EXPIRED" }
	return { ok: true, cert }
}

/** The one revocation rule for P-256 bindings: anything bound on or after the distrust date. */
export function distrusted(boundVia: BoundVia, boundAt: number, p256DistrustAt: number | null) {
	return boundVia === "p256" && p256DistrustAt !== null && boundAt >= p256DistrustAt
}
