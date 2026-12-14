import { describe, expect, it } from "vitest"
import vectors from "./__fixtures__/identity-v2-vectors.json"
import { canonicalJson } from "./crypto"
import {
	base64ToBytes,
	deviceKeyIdOf,
	isEcPublicJwk,
	isPqPublicKey,
	verifyHybrid,
} from "./identity-v2"
import type { EcPublicJwk } from "./identity-v2"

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
})
