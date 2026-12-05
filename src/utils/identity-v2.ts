import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js"
import { canonicalJson } from "./crypto"

export const REQUEST_CONTEXT = "better-lyrics/v2/request"
export const CERT_CONTEXT = "better-lyrics/v2/cert"

const EC_PARAMS = { name: "ECDSA", namedCurve: "P-384" } as const
const EC_SIGN_PARAMS = { name: "ECDSA", hash: "SHA-384" } as const
const EC_SIGNATURE_BYTES = 96
// 48-byte coordinates: exactly 64 base64url characters with no spare bits, so the alphabet check
// below is enough to make the encoding unique.
const EC_COORD_PATTERN = /^[A-Za-z0-9_-]{64}$/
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
	/** When a P-256 key vouched at the root of this key's chain of bindings; null if none did. */
	p256BoundAt: number | null
	issuedAt: number
	notAfter: number
	issuer: string
}

export interface Certificate {
	cert: CertBody
	ecSignature: string
	pqSignature: string
}

export interface V2Payload {
	v: 2
	/** The service the request is for, e.g. "unison". */
	aud: string
	/** "<METHOD> <path>", e.g. "POST /identity/bind". */
	route: string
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

/** Decodes only the one canonical encoding: atob also accepts whitespace and nonzero spare bits. */
function canonicalBase64Bytes(base64: string): Uint8Array | null {
	try {
		const bytes = base64ToBytes(base64)
		return bytesToBase64(bytes) === base64 ? bytes : null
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
		EC_COORD_PATTERN.test(jwk.x) &&
		typeof jwk.y === "string" &&
		EC_COORD_PATTERN.test(jwk.y) &&
		jwk.d === undefined
	)
}

export function isPqPublicKey(value: unknown): value is string {
	if (typeof value !== "string") return false
	return canonicalBase64Bytes(value)?.length === PQ_PUBLIC_KEY_BYTES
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
	if (typeof p.aud !== "string" || typeof p.route !== "string") return false
	return typeof b.ecSignature === "string" && typeof b.pqSignature === "string"
}

/** Whether a body claims v2. A v2 claim never falls back to v1 checks, so it cannot be downgraded. */
export function claimsV2(body: unknown): boolean {
	if (!body || typeof body !== "object") return false
	const payload = (body as Record<string, unknown>).payload
	return !!payload && typeof payload === "object" && (payload as Record<string, unknown>).v === 2
}

export interface Endpoint {
	method: string
	path: string
}

export function endpointOf(request: Request): Endpoint {
	return { method: request.method.toUpperCase(), path: new URL(request.url).pathname }
}

/** Whether a v2 payload was signed for this service and route, so it can't be replayed elsewhere. */
export function isForEndpoint(payload: V2Payload, aud: string, endpoint: Endpoint): boolean {
	return payload.aud === aud && payload.route === `${endpoint.method} ${endpoint.path}`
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

function verifyPqBytes(
	message: Uint8Array,
	signature: string,
	publicKey: Uint8Array,
	context: string
): boolean {
	try {
		const sig = base64ToBytes(signature)
		if (sig.length !== PQ_SIGNATURE_BYTES) return false
		return ml_dsa65.verify(sig, message, publicKey, { context: encoder.encode(context) })
	} catch {
		return false
	}
}

function verifyPq(message: Uint8Array, signature: string, publicKey: string, context: string) {
	try {
		return verifyPqBytes(message, signature, base64ToBytes(publicKey), context)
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
	pqSecretKey: Uint8Array
	pqPublicKey: Uint8Array
	ecPrivateJwk: JsonWebKey
	ecPublicKey: EcPublicJwk
}

/** What a verifier pins for an issuer. */
export interface IssuerPublicKey {
	pqPublicKey: Uint8Array
	ecPublicKey: EcPublicJwk
}

/** The issuer from its two secrets: a 32-byte ML-DSA seed and a P-384 private JWK. */
export function issuerFromSecrets(
	id: string,
	pqSeed: Uint8Array,
	ecPrivateJwk: JsonWebKey
): IssuerKey {
	if (pqSeed.length !== 32) throw new Error("issuer ML-DSA seed must be 32 bytes")
	const ecPublicKey = {
		kty: ecPrivateJwk.kty,
		crv: ecPrivateJwk.crv,
		x: ecPrivateJwk.x,
		y: ecPrivateJwk.y,
	}
	if (!isEcPublicJwk(ecPublicKey) || typeof ecPrivateJwk.d !== "string") {
		throw new Error("issuer EC key must be a P-384 private JWK")
	}
	const { secretKey, publicKey } = ml_dsa65.keygen(pqSeed)
	return { id, pqSecretKey: secretKey, pqPublicKey: publicKey, ecPrivateJwk, ecPublicKey }
}

/** A fresh issuer and the secrets to configure it with. Used by the keygen script and tests. */
export async function generateIssuer(id: string) {
	const pair = await crypto.subtle.generateKey(EC_PARAMS, true, ["sign", "verify"])
	const ecPrivateJwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey
	const pqSeed = crypto.getRandomValues(new Uint8Array(32))
	return { issuer: issuerFromSecrets(id, pqSeed, ecPrivateJwk), pqSeed, ecPrivateJwk }
}

export function issuerPublicKeyOf(issuer: IssuerKey): IssuerPublicKey {
	return { pqPublicKey: issuer.pqPublicKey, ecPublicKey: issuer.ecPublicKey }
}

/** Signed with both of the issuer's keys, so a forged certificate needs both algorithms broken. */
export async function signCertificate(cert: CertBody, issuer: IssuerKey): Promise<Certificate> {
	const message = encoder.encode(canonicalJson(cert))
	const ecKey = await crypto.subtle.importKey("jwk", issuer.ecPrivateJwk, EC_PARAMS, false, [
		"sign",
	])
	const ecSignature = new Uint8Array(await crypto.subtle.sign(EC_SIGN_PARAMS, ecKey, message))
	const pqSignature = ml_dsa65.sign(message, issuer.pqSecretKey, {
		context: encoder.encode(CERT_CONTEXT),
	})
	return {
		cert,
		ecSignature: bytesToBase64(ecSignature),
		pqSignature: bytesToBase64(pqSignature),
	}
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
		(c.p256BoundAt === null || Number.isSafeInteger(c.p256BoundAt)) &&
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
	issuers: ReadonlyMap<string, IssuerPublicKey>,
	now: number,
	p256DistrustAt: number | null
): Promise<{ ok: true; cert: CertBody } | { ok: false; problem: CertProblem }> {
	if (!value || typeof value !== "object") return { ok: false, problem: "CERT_INVALID" }
	const { cert, ecSignature, pqSignature } = value as Record<string, unknown>
	if (!isCertBody(cert) || typeof ecSignature !== "string" || typeof pqSignature !== "string") {
		return { ok: false, problem: "CERT_INVALID" }
	}
	const issuer = issuers.get(cert.issuer)
	if (!issuer) return { ok: false, problem: "CERT_INVALID" }
	const message = encoder.encode(canonicalJson(cert))
	const valid =
		(await verifyEc(message, ecSignature, issuer.ecPublicKey)) &&
		verifyPqBytes(message, pqSignature, issuer.pqPublicKey, CERT_CONTEXT)
	if (!valid) return { ok: false, problem: "CERT_INVALID" }
	if ((await deviceKeyIdOf(cert.ecPublicKey, cert.pqPublicKey)) !== cert.deviceKeyId) {
		return { ok: false, problem: "CERT_INVALID" }
	}
	if (distrusted(cert.p256BoundAt, p256DistrustAt)) {
		return { ok: false, problem: "CERT_DISTRUSTED" }
	}
	if (now > cert.notAfter) return { ok: false, problem: "CERT_EXPIRED" }
	return { ok: true, cert }
}

/**
 * The one revocation rule for P-256: a key whose chain of bindings starts with a P-256 voucher on
 * or after the distrust date. Keys vouched for by such a key inherit its p256BoundAt, so chaining
 * devices can't escape the rule.
 */
export function distrusted(p256BoundAt: number | null, p256DistrustAt: number | null): boolean {
	return p256BoundAt !== null && p256DistrustAt !== null && p256BoundAt >= p256DistrustAt
}
