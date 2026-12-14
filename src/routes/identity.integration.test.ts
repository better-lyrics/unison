import { config } from "@/config"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedUser,
} from "@/test/integration-harness"
import { signedRequest } from "@/utils/auth"
import { canonicalJson, hashPublicKey } from "@/utils/crypto"
import {
	type Certificate,
	type EcPublicJwk,
	type IssuerKey,
	type IssuerPublicKey,
	REQUEST_CONTEXT,
	bytesToBase64,
	checkCertificate,
	deviceKeyIdOf,
	generateIssuer,
	issuerPublicKeyOf,
} from "@/utils/identity-v2"
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js"
import { Elysia } from "elysia"
import { exportPKCS8, generateKeyPair, jwtVerify } from "jose"
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest"
import { authRoutes } from "./auth"
import { identityRoutes } from "./identity"

const encoder = new TextEncoder()
let issuer: IssuerKey
let issuers: Map<string, IssuerPublicKey>

interface Device {
	deviceKeyId: string
	ecPublicKey: EcPublicJwk
	pqPublicKey: string
	sign(payload: object): Promise<{ ecSignature: string; pqSignature: string }>
}

async function makeDevice(): Promise<Device> {
	const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, [
		"sign",
		"verify",
	])
	const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey)
	const ecPublicKey: EcPublicJwk = {
		kty: "EC",
		crv: "P-384",
		x: jwk.x as string,
		y: jwk.y as string,
	}
	const pq = ml_dsa65.keygen(crypto.getRandomValues(new Uint8Array(32)))
	const pqPublicKey = bytesToBase64(pq.publicKey)
	return {
		deviceKeyId: await deviceKeyIdOf(ecPublicKey, pqPublicKey),
		ecPublicKey,
		pqPublicKey,
		async sign(payload) {
			const msg = encoder.encode(canonicalJson(payload))
			const ec = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-384" }, pair.privateKey, msg)
			const pqSig = ml_dsa65.sign(msg, pq.secretKey, { context: encoder.encode(REQUEST_CONTEXT) })
			return { ecSignature: bytesToBase64(new Uint8Array(ec)), pqSignature: bytesToBase64(pqSig) }
		},
	}
}

interface P256Identity {
	keyId: string
	publicKey: JsonWebKey
	sign(payload: object): Promise<string>
}

async function makeP256(): Promise<P256Identity> {
	const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])
	const exported = await crypto.subtle.exportKey("jwk", pair.publicKey)
	const publicKey: JsonWebKey = { kty: "EC", crv: "P-256", x: exported.x, y: exported.y }
	return {
		keyId: await hashPublicKey(publicKey),
		publicKey,
		async sign(payload) {
			const msg = encoder.encode(canonicalJson(payload))
			const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, msg)
			return bytesToBase64(new Uint8Array(sig))
		},
	}
}

const fresh = () => ({ timestamp: Date.now(), nonce: crypto.randomUUID() })

function bindPayload(keyId: string, device: Device, extra: Record<string, unknown>) {
	return {
		action: "bind",
		v: 2,
		aud: "unison",
		route: "POST /identity/bind",
		keyId,
		deviceKeyId: device.deviceKeyId,
		kind: "device",
		ecPublicKey: device.ecPublicKey,
		pqPublicKey: device.pqPublicKey,
		...fresh(),
		...extra,
	}
}

async function migrateBody(id: P256Identity, device: Device, voucherSigner = id) {
	const payload = bindPayload(id.keyId, device, { via: "p256", label: "Test browser" })
	return {
		payload,
		...(await device.sign(payload)),
		voucher: { signature: await voucherSigner.sign(payload), publicKey: id.publicKey },
	}
}

async function vouchedBody(
	keyId: string,
	device: Device,
	voucher: Device,
	via: "device" | "export",
	kind: "device" | "export" = "device"
) {
	const payload = bindPayload(keyId, device, { via, kind, voucherKeyId: voucher.deviceKeyId })
	return { payload, ...(await device.sign(payload)), voucher: await voucher.sign(payload) }
}

async function v2Body(
	keyId: string,
	device: Device,
	fields: Record<string, unknown> = {},
	route = "POST /write"
) {
	const payload = {
		...fields,
		v: 2,
		aud: "unison",
		route,
		keyId,
		deviceKeyId: device.deviceKeyId,
		...fresh(),
	}
	return { payload, ...(await device.sign(payload)) }
}

const renewBody = (keyId: string, device: Device) =>
	v2Body(keyId, device, { action: "renew" }, "POST /identity/renew")
const revokeBody = (keyId: string, device: Device, target: string) =>
	v2Body(keyId, device, { action: "revoke", target }, "POST /identity/devices/revoke")

interface Reply {
	status: number
	body: {
		success: boolean
		code?: string
		data?: {
			keyId?: string
			certificate?: Certificate
			revoked?: string[] | string
			devices?: { deviceKeyId: string; revokedAt: number | null }[]
		}
	}
}

describeIntegration("identity v2 (integration)", () => {
	let db: IntegrationDb
	let app: { handle(req: Request): Promise<Response> }
	const distrustAt = config.identity.p256DistrustAt

	beforeAll(async () => {
		db = await openIntegrationDb()
		issuer = (await generateIssuer("test-issuer-1")).issuer
		issuers = new Map([[issuer.id, issuerPublicKeyOf(issuer)]])
		db.env.IDENTITY_ISSUER = issuer
		app = new Elysia()
			.use(identityRoutes(db.env))
			.use(authRoutes(db.env))
			.use(
				new Elysia()
					.decorate("env", db.env)
					.use(signedRequest)
					.post("/write", ({ keyId }) => ({ success: true, data: { keyId } }))
			)
	})

	afterAll(async () => {
		await db.pool.end()
	})

	beforeEach(async () => {
		await db.pool.query("DELETE FROM identity_device_keys")
	})

	afterEach(() => {
		db.env.IDENTITY_ISSUER = issuer
		db.env.STORE_JWT_PRIVATE_KEY = undefined
		Object.assign(config.identity, { p256DistrustAt: distrustAt })
	})

	async function post(path: string, body: unknown): Promise<Reply> {
		const res = await app.handle(
			new Request(`http://localhost${path}`, {
				method: path.startsWith("/identity/revocations") ? "GET" : "POST",
				headers: { "content-type": "application/json" },
				body: path.startsWith("/identity/revocations") ? undefined : JSON.stringify(body),
			})
		)
		return { status: res.status, body: (await res.json()) as Reply["body"] }
	}

	async function migrated() {
		const id = await makeP256()
		const device = await makeDevice()
		const res = await post("/identity/bind", await migrateBody(id, device))
		expect(res.status).toBe(200)
		return { id, device, certificate: res.body.data?.certificate as Certificate }
	}

	it("migrates a P-256 identity: the certificate verifies and v2 writes act as the same keyId", async () => {
		const { id, device, certificate } = await migrated()

		const checked = await checkCertificate(certificate, issuers, Date.now(), null)
		expect(checked).toMatchObject({
			ok: true,
			cert: { keyId: id.keyId, deviceKeyId: device.deviceKeyId, boundVia: "p256" },
		})

		const write = await post("/write", await v2Body(id.keyId, device))
		expect(write).toMatchObject({ status: 200, body: { data: { keyId: id.keyId } } })

		const v1Payload = { keyId: id.keyId, ...fresh() }
		const v1 = await post("/write", { payload: v1Payload, signature: await id.sign(v1Payload) })
		expect(v1.status).toBe(200)
	})

	it("refuses a binding vouched for by a different P-256 key", async () => {
		const victim = await makeP256()
		const attacker = await makeP256()
		const device = await makeDevice()
		const res = await post("/identity/bind", await migrateBody(victim, device, attacker))
		expect(res).toMatchObject({ status: 403, body: { code: "VOUCHER_INVALID" } })
		const rows = await db.pool.query("SELECT 1 FROM identity_device_keys")
		expect(rows.rowCount).toBe(0)
	})

	it("refuses a binding without proof that the caller holds the new key", async () => {
		const id = await makeP256()
		const device = await makeDevice()
		const other = await makeDevice()
		const body = await migrateBody(id, device)
		const res = await post("/identity/bind", { ...body, ...(await other.sign(body.payload)) })
		expect(res).toMatchObject({ status: 401, body: { code: "INVALID_SIGNATURE" } })
	})

	it("never downgrades a body that claims v2 to a v1 check", async () => {
		const id = await makeP256()
		const payload = { v: 2, keyId: id.keyId, ...fresh() }
		const res = await post("/write", {
			payload,
			signature: await id.sign(payload),
			publicKey: id.publicKey,
		})
		expect(res).toMatchObject({ status: 400, body: { code: "INVALID_SIGNED_BODY" } })
	})

	it("rejects a v2 write from a device key bound to another identity", async () => {
		const { device } = await migrated()
		const other = await makeP256()
		const res = await post("/write", await v2Body(other.keyId, device))
		expect(res).toMatchObject({ status: 401, body: { code: "DEVICE_UNKNOWN" } })
	})

	it("binds the same device again without a second row, and won't move it to another identity", async () => {
		const { id, device } = await migrated()
		const again = await post("/identity/bind", await migrateBody(id, device))
		expect(again.status).toBe(200)
		const rows = await db.pool.query("SELECT 1 FROM identity_device_keys")
		expect(rows.rowCount).toBe(1)

		const other = await makeP256()
		const moved = await post("/identity/bind", await migrateBody(other, device))
		expect(moved).toMatchObject({ status: 409, body: { code: "DEVICE_KEY_TAKEN" } })
	})

	it("lets devices and export keys vouch, but export keys can't sign writes", async () => {
		const { id, device } = await migrated()
		const exportKey = await makeDevice()
		const exported = await post(
			"/identity/bind",
			await vouchedBody(id.keyId, exportKey, device, "device", "export")
		)
		expect(exported.status).toBe(200)
		expect(exported.body.data?.certificate).toBeUndefined()

		const write = await post("/write", await v2Body(id.keyId, exportKey))
		expect(write).toMatchObject({ status: 403, body: { code: "EXPORT_KEY_NOT_ALLOWED" } })

		const imported = await makeDevice()
		const res = await post(
			"/identity/bind",
			await vouchedBody(id.keyId, imported, exportKey, "export")
		)
		expect(res.status).toBe(200)
		expect((await post("/write", await v2Body(id.keyId, imported))).status).toBe(200)

		const exportForExport = await makeDevice()
		const refused = await post(
			"/identity/bind",
			await vouchedBody(id.keyId, exportForExport, exportKey, "export", "export")
		)
		expect(refused).toMatchObject({ status: 403, body: { code: "VOUCHER_INVALID" } })
	})

	it("revokes a device: its writes and renewals stop and it shows on the revocation list", async () => {
		const { id, device } = await migrated()
		const second = await makeDevice()
		expect(
			(await post("/identity/bind", await vouchedBody(id.keyId, second, device, "device"))).status
		).toBe(200)

		const self = await post(
			"/identity/devices/revoke",
			await revokeBody(id.keyId, device, device.deviceKeyId)
		)
		expect(self).toMatchObject({ status: 400, body: { code: "CANNOT_REVOKE_SELF" } })

		const revoked = await post(
			"/identity/devices/revoke",
			await revokeBody(id.keyId, device, second.deviceKeyId)
		)
		expect(revoked.status).toBe(200)

		const write = await post("/write", await v2Body(id.keyId, second))
		expect(write).toMatchObject({ status: 403, body: { code: "DEVICE_REVOKED" } })
		const renew = await post("/identity/renew", await renewBody(id.keyId, second))
		expect(renew).toMatchObject({ status: 403, body: { code: "DEVICE_REVOKED" } })
		const rebind = await post("/identity/bind", await migrateBody(id, second))
		expect(rebind).toMatchObject({ status: 403, body: { code: "DEVICE_REVOKED" } })

		const list = await post("/identity/revocations", undefined)
		expect(list.body.data?.revoked).toEqual([second.deviceKeyId])
	})

	it("renews from its own record and keeps boundAt", async () => {
		const { id, device, certificate } = await migrated()
		const renewed = await post("/identity/renew", await renewBody(id.keyId, device))
		expect(renewed.status).toBe(200)
		const next = renewed.body.data?.certificate as Certificate
		expect(next.cert.boundAt).toBe(certificate.cert.boundAt)
		expect(next.cert.notAfter).toBeGreaterThanOrEqual(certificate.cert.notAfter)
	})

	it("stops P-256 bindings made on or after the distrust date, and closes P-256 migration", async () => {
		const { id, device } = await migrated()
		Object.assign(config.identity, { p256DistrustAt: Date.now() - 60_000 })

		const write = await post("/write", await v2Body(id.keyId, device))
		expect(write).toMatchObject({ status: 403, body: { code: "CERT_DISTRUSTED" } })
		const renew = await post("/identity/renew", await renewBody(id.keyId, device))
		expect(renew).toMatchObject({ status: 403, body: { code: "CERT_DISTRUSTED" } })

		const late = await post("/identity/bind", await migrateBody(id, await makeDevice()))
		expect(late).toMatchObject({ status: 410, body: { code: "P256_MIGRATION_CLOSED" } })
	})

	it("caps active device keys per identity", async () => {
		const { id, device } = await migrated()
		for (let i = 1; i < config.identity.maxActive.device; i++) {
			const next = await makeDevice()
			expect(
				(await post("/identity/bind", await vouchedBody(id.keyId, next, device, "device"))).status
			).toBe(200)
		}
		const over = await post(
			"/identity/bind",
			await vouchedBody(id.keyId, await makeDevice(), device, "device")
		)
		expect(over).toMatchObject({ status: 409, body: { code: "DEVICE_LIMIT" } })
	})

	it("regression: binding a new identity's first device again re-issues its certificate", async () => {
		const device = await makeDevice()
		const first = bindPayload(device.deviceKeyId, device, { via: "new" })
		expect(
			(await post("/identity/bind", { payload: first, ...(await device.sign(first)) })).status
		).toBe(200)
		expect((await post("/write", await v2Body(device.deviceKeyId, device))).status).toBe(200)

		const again = bindPayload(device.deviceKeyId, device, { via: "new" })
		const res = await post("/identity/bind", { payload: again, ...(await device.sign(again)) })
		expect(res.status).toBe(200)
		expect(res.body.data?.certificate?.cert.boundVia).toBe("new")
	})

	it("creates a new identity from its first device, but not over an existing keyId", async () => {
		const device = await makeDevice()
		const payload = bindPayload(device.deviceKeyId, device, { via: "new" })
		const res = await post("/identity/bind", { payload, ...(await device.sign(payload)) })
		expect(res.status).toBe(200)
		expect((await post("/write", await v2Body(device.deviceKeyId, device))).status).toBe(200)

		const squatter = await makeDevice()
		await seedUser(db, squatter.deviceKeyId)
		const taken = bindPayload(squatter.deviceKeyId, squatter, { via: "new" })
		const refused = await post("/identity/bind", {
			payload: taken,
			...(await squatter.sign(taken)),
		})
		expect(refused).toMatchObject({ status: 409, body: { code: "IDENTITY_EXISTS" } })
	})

	it("regression: the P-256 distrust rule reaches devices vouched for by a P-256-bound device", async () => {
		const { id, device } = await migrated()
		const chained = await makeDevice()
		const bound = await post(
			"/identity/bind",
			await vouchedBody(id.keyId, chained, device, "device")
		)
		expect(bound.status).toBe(200)
		const certificate = bound.body.data?.certificate as Certificate
		expect(certificate.cert).toMatchObject({ boundVia: "device" })
		expect(certificate.cert.p256BoundAt).not.toBeNull()

		Object.assign(config.identity, { p256DistrustAt: Date.now() - 60_000 })
		expect(await checkCertificate(certificate, issuers, Date.now(), Date.now() - 60_000)).toEqual({
			ok: false,
			problem: "CERT_DISTRUSTED",
		})
		const write = await post("/write", await v2Body(id.keyId, chained))
		expect(write).toMatchObject({ status: 403, body: { code: "CERT_DISTRUSTED" } })
		const further = await post(
			"/identity/bind",
			await vouchedBody(id.keyId, await makeDevice(), chained, "device")
		)
		expect(further).toMatchObject({ status: 403, body: { code: "VOUCHER_INVALID" } })
	})

	it("keeps devices of a new identity out of the P-256 distrust rule", async () => {
		const device = await makeDevice()
		const payload = bindPayload(device.deviceKeyId, device, { via: "new" })
		const res = await post("/identity/bind", { payload, ...(await device.sign(payload)) })
		expect(res.body.data?.certificate?.cert.p256BoundAt).toBeNull()
		Object.assign(config.identity, { p256DistrustAt: 1 })
		expect((await post("/write", await v2Body(device.deviceKeyId, device))).status).toBe(200)
	})

	it("refuses a v2 body signed for another service or route", async () => {
		const { id, device } = await migrated()
		const forRenew = await renewBody(id.keyId, device)
		const replayed = await post("/write", forRenew)
		expect(replayed).toMatchObject({ status: 401, body: { code: "WRONG_ENDPOINT" } })

		const payload = { ...(await v2Body(id.keyId, device)).payload, aud: "theme-store" }
		const store = await post("/write", { payload, ...(await device.sign(payload)) })
		expect(store).toMatchObject({ status: 401, body: { code: "WRONG_ENDPOINT" } })

		const fresh = await makeDevice()
		const bind = bindPayload(id.keyId, fresh, { via: "p256", route: "POST /identity/renew" })
		const res = await post("/identity/bind", {
			payload: bind,
			...(await fresh.sign(bind)),
			voucher: { signature: await id.sign(bind) },
		})
		expect(res).toMatchObject({ status: 401, body: { code: "WRONG_ENDPOINT" } })
	})

	it("doesn't count devices whose certificate expired toward the cap", async () => {
		const { id, device } = await migrated()
		const others: Device[] = []
		for (let i = 1; i < config.identity.maxActive.device; i++) {
			const next = await makeDevice()
			others.push(next)
			await post("/identity/bind", await vouchedBody(id.keyId, next, device, "device"))
		}
		const extra = await makeDevice()
		expect(
			(await post("/identity/bind", await vouchedBody(id.keyId, extra, device, "device"))).status
		).toBe(409)

		await db.pool.query(
			"UPDATE identity_device_keys SET cert_not_after = 1 WHERE device_key_id = $1",
			[others[0].deviceKeyId]
		)
		const bound = await post("/identity/bind", await vouchedBody(id.keyId, extra, device, "device"))
		expect(bound.status).toBe(200)
		// The dormant browser still works and renews when it comes back.
		expect((await post("/identity/renew", await renewBody(id.keyId, others[0]))).status).toBe(200)
	})

	it("refuses labels with control or bidi-override characters", async () => {
		const id = await makeP256()
		const device = await makeDevice()
		for (const label of ["Firefox\nAdmin", "Firefox\u202Eon Linux"]) {
			const payload = bindPayload(id.keyId, device, { via: "p256", label })
			const res = await post("/identity/bind", {
				payload,
				...(await device.sign(payload)),
				voucher: { signature: await id.sign(payload), publicKey: id.publicKey },
			})
			expect(res).toMatchObject({ status: 400, body: { code: "INVALID_SIGNED_BODY" } })
		}
	})

	it("separates lyrics reads, rotates refresh tokens once and cuts off revoked devices", async () => {
		const keys = await generateKeyPair("ES384", { extractable: true })
		db.env.STORE_JWT_PRIVATE_KEY = await exportPKCS8(keys.privateKey)
		db.env.IDENTITY_ISSUER = null
		const { id, device, certificate } = await migrated()
		expect(certificate).toBeUndefined()
		const second = await makeDevice()
		expect(
			(await post("/identity/bind", await vouchedBody(id.keyId, second, device, "device"))).status
		).toBe(200)
		const challenge = await app.handle(new Request("http://localhost/auth/challenge"))
		const {
			data: { nonce },
		} = (await challenge.json()) as { data: { nonce: string } }
		const proof = await v2Body(id.keyId, second, {}, "POST /auth/device")
		const payload = { ...proof.payload, nonce }
		const login = await post("/auth/device", { payload, ...(await second.sign(payload)) })
		expect(login.status).toBe(200)
		const tokens = login.body.data as unknown as {
			accessToken: string
			lyricsToken: string
			refreshToken: string
		}
		const { payload: claims } = await jwtVerify(
			(login.body.data as unknown as { storeToken: string }).storeToken,
			keys.publicKey,
			{ issuer: "unison", audience: "theme-store", algorithms: ["ES384"] }
		)
		expect(claims).toMatchObject({ scope: "themes", sub: id.keyId, device: second.deviceKeyId })
		const authorized = async (token: string) =>
			(
				await app.handle(
					new Request("http://localhost/identity/devices", {
						method: "POST",
						headers: { authorization: `Bearer ${token}` },
					})
				)
			).status
		expect(await authorized(tokens.accessToken)).toBe(200)
		expect(await authorized(tokens.lyricsToken)).toBe(401)
		expect(await authorized(tokens.refreshToken)).toBe(401)
		const refresh = (refreshToken: string) => post("/auth/refresh", { refreshToken })
		const results = await Promise.all([refresh(tokens.refreshToken), refresh(tokens.refreshToken)])
		expect(results.map((r) => r.status).sort()).toEqual([200, 401])
		const next = results.find((r) => r.status === 200)?.body.data as unknown as typeof tokens
		expect(next.refreshToken).not.toBe(tokens.refreshToken)
		expect(
			(
				await post(
					"/identity/devices/revoke",
					await revokeBody(id.keyId, device, second.deviceKeyId)
				)
			).status
		).toBe(200)
		expect(await authorized(next.accessToken)).toBe(401)
		expect((await refresh(next.refreshToken)).status).toBe(401)
	})
})
