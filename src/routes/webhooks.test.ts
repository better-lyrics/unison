import { createHmac } from "node:crypto"
import type { Env } from "@/types"
import { describe, expect, it } from "vitest"
import { webhookRoutes } from "./webhooks"

const SECRET = "whsec-test"

const testModeBody = JSON.stringify({
	type: "membership.started",
	live_mode: false,
	created: 1765100000,
	data: { id: 41827, status: "active", membership_level_name: "Forte" },
})

const makeEnv = (secret: string | null) => ({ BMC_WEBHOOK_SECRET: secret }) as unknown as Env

const post = (body: string, signature: string) =>
	new Request("http://localhost/webhooks/bmc", {
		method: "POST",
		headers: { "content-type": "application/json", "x-signature-sha256": signature },
		body,
	})

const sign = (body: string) => createHmac("sha256", SECRET).update(body).digest("hex")

describe("POST /webhooks/bmc", () => {
	it("returns 404 when the secret is unset (deploy dark)", async () => {
		const res = await webhookRoutes(makeEnv(null)).handle(post(testModeBody, sign(testModeBody)))
		expect(res.status).toBe(404)
	})

	it("returns 401 for a bad signature", async () => {
		const res = await webhookRoutes(makeEnv(SECRET)).handle(post(testModeBody, "0".repeat(64)))
		expect(res.status).toBe(401)
	})

	it("acknowledges a signed test-mode event without applying it", async () => {
		const res = await webhookRoutes(makeEnv(SECRET)).handle(post(testModeBody, sign(testModeBody)))
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, data: { applied: false } })
	})
})
