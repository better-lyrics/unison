/**
 * Writes src/utils/__fixtures__/identity-v2-vectors.json: keys, a certificate and signed bodies
 * that every v2 signer and verifier (extension, store-api, Castle) should agree on. The keys are
 * test-only. Re-running makes new keys and signatures; the vectors stay valid either way.
 */
import fs from "node:fs"
import path from "node:path"
import { canonicalJson, hashPublicKey } from "@/utils/crypto"
import {
	type CertBody,
	type EcPublicJwk,
	REQUEST_CONTEXT,
	bytesToBase64,
	deviceKeyIdOf,
	generateIssuer,
	signCertificate,
} from "@/utils/identity-v2"
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js"

const NOW = 1_767_225_600_000
const DAY = 24 * 60 * 60 * 1000
const encoder = new TextEncoder()

function seed(): Uint8Array {
	return crypto.getRandomValues(new Uint8Array(32))
}

async function ecSign(jwk: JsonWebKey, curve: "P-256" | "P-384", payload: object): Promise<string> {
	const key = await crypto.subtle.importKey(
		"jwk",
		jwk,
		{ name: "ECDSA", namedCurve: curve },
		false,
		["sign"]
	)
	const hash = curve === "P-256" ? "SHA-256" : "SHA-384"
	const sig = await crypto.subtle.sign(
		{ name: "ECDSA", hash },
		key,
		encoder.encode(canonicalJson(payload))
	)
	return bytesToBase64(new Uint8Array(sig))
}

async function ecPair(curve: "P-256" | "P-384") {
	const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: curve }, true, [
		"sign",
		"verify",
	])
	const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
	const pub = await crypto.subtle.exportKey("jwk", pair.publicKey)
	return {
		privateJwk,
		publicJwk: { kty: "EC", crv: curve, x: pub.x as string, y: pub.y as string },
	}
}

async function device() {
	const ec = await ecPair("P-384")
	const pqSeed = seed()
	const { secretKey, publicKey } = ml_dsa65.keygen(pqSeed)
	const pqPublicKey = bytesToBase64(publicKey)
	const ecPublicKey = ec.publicJwk as EcPublicJwk
	const deviceKeyId = await deviceKeyIdOf(ecPublicKey, pqPublicKey)
	const sign = async (payload: object) => ({
		ecSignature: await ecSign(ec.privateJwk, "P-384", payload),
		pqSignature: bytesToBase64(
			ml_dsa65.sign(encoder.encode(canonicalJson(payload)), secretKey, {
				context: encoder.encode(REQUEST_CONTEXT),
			})
		),
	})
	return {
		pub: {
			ecPrivateJwk: ec.privateJwk,
			ecPublicKey,
			pqSeed: bytesToBase64(pqSeed),
			pqPublicKey,
			deviceKeyId,
		},
		sign,
	}
}

async function main() {
	const {
		issuer,
		pqSeed: issuerSeed,
		ecPrivateJwk: issuerEcPrivateJwk,
	} = await generateIssuer("test-issuer-1")

	const p256 = await ecPair("P-256")
	const keyId = await hashPublicKey(p256.publicJwk)

	const dev = await device()
	const other = await device()

	const cert: CertBody = {
		v: 2,
		keyId,
		deviceKeyId: dev.pub.deviceKeyId,
		ecPublicKey: dev.pub.ecPublicKey,
		pqPublicKey: dev.pub.pqPublicKey,
		boundVia: "p256",
		boundAt: NOW - DAY,
		p256BoundAt: NOW - DAY,
		issuedAt: NOW - DAY,
		notAfter: NOW - DAY + 90 * DAY,
		issuer: issuer.id,
	}
	const certificate = await signCertificate(cert, issuer)

	const requestPayload = {
		themeId: "example-theme",
		rating: 5,
		v: 2,
		aud: "theme-store",
		route: "POST /api/rate/example-theme",
		keyId,
		deviceKeyId: dev.pub.deviceKeyId,
		timestamp: NOW,
		nonce: "0f8e3b1c-6c4e-4d0b-9d3e-2a7f5c1b9e44",
	}
	const request = { payload: requestPayload, ...(await dev.sign(requestPayload)), certificate }

	const bindPayload = {
		action: "bind",
		v: 2,
		aud: "unison",
		route: "POST /identity/bind",
		keyId,
		deviceKeyId: dev.pub.deviceKeyId,
		kind: "device",
		label: "Test browser",
		ecPublicKey: dev.pub.ecPublicKey,
		pqPublicKey: dev.pub.pqPublicKey,
		via: "p256",
		timestamp: NOW,
		nonce: "5b2d8c1e-0a3f-4e6b-8c7d-1f9a2b3c4d5e",
	}
	const bind = {
		payload: bindPayload,
		...(await dev.sign(bindPayload)),
		voucher: {
			signature: await ecSign(p256.privateJwk, "P-256", bindPayload),
			publicKey: p256.publicJwk,
		},
	}

	const tampered = { ...request, payload: { ...requestPayload, rating: 1 } }
	const wrongSigner = { ...request, ...(await other.sign(requestPayload)) }
	const certForOtherDevice = await signCertificate(
		{
			...cert,
			deviceKeyId: other.pub.deviceKeyId,
			ecPublicKey: other.pub.ecPublicKey,
			pqPublicKey: other.pub.pqPublicKey,
		},
		issuer
	)
	const forgedCert = { ...certificate, cert: { ...cert, notAfter: cert.notAfter + 365 * DAY } }
	// A device vouched for by a P-256-bound device: it inherits p256BoundAt, so the date rule reaches it.
	const chainedCert = await signCertificate(
		{ ...cert, boundVia: "device", boundAt: NOW - DAY / 2, p256BoundAt: NOW - DAY },
		issuer
	)
	// The same 1,952 bytes with a nonzero spare bit in the last character: not the canonical encoding.
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	const pq = dev.pub.pqPublicKey
	const last = pq.length - 2
	const nonCanonicalPq = `${pq.slice(0, last)}${alphabet[alphabet.indexOf(pq[last]) | 1]}${pq.slice(last + 1)}`

	const vectors = {
		description:
			"Identity v2 test vectors. Test-only keys. Verify with the clock set to `now`. See docs/identity-v2.md.",
		now: NOW,
		requestContext: REQUEST_CONTEXT,
		certContext: "better-lyrics/v2/cert",
		issuer: {
			id: issuer.id,
			pqSeed: bytesToBase64(issuerSeed),
			ecPrivateJwk: issuerEcPrivateJwk,
			pqPublicKey: bytesToBase64(issuer.pqPublicKey),
			ecPublicKey: issuer.ecPublicKey,
		},
		p256: { ...p256, keyId },
		device: dev.pub,
		certificate,
		canonicalPayload: canonicalJson(requestPayload),
		valid: { request, bind },
		invalid: {
			tamperedPayload: { body: tampered, expect: "INVALID_SIGNATURE" },
			signedByAnotherDevice: { body: wrongSigner, expect: "INVALID_SIGNATURE" },
			certificateForAnotherDevice: {
				body: { ...request, certificate: certForOtherDevice },
				expect: "CERT_MISMATCH",
			},
			certificateNotAfterEdited: { certificate: forgedCert, expect: "CERT_INVALID" },
			expiredAt: { now: cert.notAfter + 1, expect: "CERT_EXPIRED" },
			distrustedAt: { p256DistrustAt: cert.boundAt, expect: "CERT_DISTRUSTED" },
			distrustedChain: {
				certificate: chainedCert,
				p256DistrustAt: cert.boundAt,
				expect: "CERT_DISTRUSTED",
			},
			nonCanonicalPqPublicKey: { pqPublicKey: nonCanonicalPq, expect: "INVALID_SIGNED_BODY" },
		},
	}

	const out = path.resolve(
		new URL(".", import.meta.url).pathname,
		"../src/utils/__fixtures__/identity-v2-vectors.json"
	)
	fs.writeFileSync(out, `${JSON.stringify(vectors, null, "\t")}\n`)
	console.log(`wrote ${out}`)
}

main()
