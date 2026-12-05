import { describe, expect, it } from "vitest"
import vectors from "./__fixtures__/identity-v2-vectors.json"
import { canonicalJson } from "./crypto"
import {
	base64ToBytes,
	checkCertificate,
	deviceKeyIdOf,
	isEcPublicJwk,
	isPqPublicKey,
	verifyHybrid,
} from "./identity-v2"
import type { EcPublicJwk, IssuerPublicKey } from "./identity-v2"

const issuers = new Map<string, IssuerPublicKey>([
	[
		vectors.issuer.id,
		{
			pqPublicKey: base64ToBytes(vectors.issuer.pqPublicKey),
			ecPublicKey: vectors.issuer.ecPublicKey as EcPublicJwk,
		},
	],
])
const device = {
	ecPublicKey: vectors.device.ecPublicKey as EcPublicJwk,
	pqPublicKey: vectors.device.pqPublicKey,
}
const { request } = vectors.valid

describe("identity v2 vectors", () => {
	it("derives the deviceKeyId and canonical payload the other repos use", async () => {
		expect(await deviceKeyIdOf(device.ecPublicKey, device.pqPublicKey)).toBe(
			vectors.device.deviceKeyId
		)
		expect(canonicalJson(request.payload)).toBe(vectors.canonicalPayload)
	})

	it("accepts the valid request and rejects a tampered or foreign one", async () => {
		expect(
			await verifyHybrid(request.payload, request.ecSignature, request.pqSignature, device)
		).toBe(true)
		const tampered = vectors.invalid.tamperedPayload.body
		expect(
			await verifyHybrid(tampered.payload, tampered.ecSignature, tampered.pqSignature, device)
		).toBe(false)
		const foreign = vectors.invalid.signedByAnotherDevice.body
		expect(
			await verifyHybrid(foreign.payload, foreign.ecSignature, foreign.pqSignature, device)
		).toBe(false)
	})

	it("needs both halves: a valid P-384 signature with a broken ML-DSA one fails", async () => {
		const first = request.pqSignature[0] === "A" ? "B" : "A"
		const broken = `${first}${request.pqSignature.slice(1)}`
		expect(await verifyHybrid(request.payload, request.ecSignature, broken, device)).toBe(false)
	})

	it("checks the certificate's signature, expiry and the P-256 date rule", async () => {
		const ok = await checkCertificate(vectors.certificate, issuers, vectors.now, null)
		expect(ok.ok).toBe(true)

		const edited = vectors.invalid.certificateNotAfterEdited.certificate
		expect(await checkCertificate(edited, issuers, vectors.now, null)).toEqual({
			ok: false,
			problem: "CERT_INVALID",
		})
		expect(
			await checkCertificate(vectors.certificate, issuers, vectors.invalid.expiredAt.now, null)
		).toEqual({ ok: false, problem: "CERT_EXPIRED" })
		const distrustAt = vectors.invalid.distrustedAt.p256DistrustAt
		expect(await checkCertificate(vectors.certificate, issuers, vectors.now, distrustAt)).toEqual({
			ok: false,
			problem: "CERT_DISTRUSTED",
		})
		expect(
			await checkCertificate(vectors.certificate, issuers, vectors.now, distrustAt + 1)
		).toMatchObject({ ok: true })
	})

	it("needs both issuer signatures on a certificate", async () => {
		const { certificate } = vectors
		const flip = (sig: string) => `${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`
		for (const broken of [
			{ ...certificate, ecSignature: flip(certificate.ecSignature) },
			{ ...certificate, pqSignature: flip(certificate.pqSignature) },
		]) {
			expect(await checkCertificate(broken, issuers, vectors.now, null)).toEqual({
				ok: false,
				problem: "CERT_INVALID",
			})
		}
	})

	it("regression: distrusts a device vouched for by a P-256-bound device", async () => {
		const chain = vectors.invalid.distrustedChain
		expect(chain.certificate.cert.boundVia).toBe("device")
		expect(await checkCertificate(chain.certificate, issuers, vectors.now, null)).toMatchObject({
			ok: true,
		})
		expect(
			await checkCertificate(chain.certificate, issuers, vectors.now, chain.p256DistrustAt)
		).toEqual({ ok: false, problem: "CERT_DISTRUSTED" })
	})

	it("regression: accepts only the canonical encoding of a public key", () => {
		const pq = vectors.invalid.nonCanonicalPqPublicKey.pqPublicKey
		expect(base64ToBytes(pq)).toEqual(base64ToBytes(vectors.device.pqPublicKey))
		expect(isPqPublicKey(vectors.device.pqPublicKey)).toBe(true)
		expect(isPqPublicKey(pq)).toBe(false)
		expect(isPqPublicKey(` ${vectors.device.pqPublicKey}`)).toBe(false)

		const ec = vectors.device.ecPublicKey
		expect(isEcPublicJwk(ec)).toBe(true)
		const plus = ec.x.includes("-") ? ec.x.replace("-", "+") : `+${ec.x.slice(1)}`
		expect(isEcPublicJwk({ ...ec, x: plus })).toBe(false)
	})

	it("rejects a certificate from an issuer that isn't pinned", async () => {
		expect(await checkCertificate(vectors.certificate, new Map(), vectors.now, null)).toEqual({
			ok: false,
			problem: "CERT_INVALID",
		})
	})
})
