import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"
import { parseMembershipEvent, verifyBmcSignature } from "./bmc-webhook"

const event = {
	type: "membership.started",
	live_mode: true,
	created: 1765100000,
	data: {
		id: 41827,
		status: "active",
		membership_level_name: "Forte",
		supporter_email: "ren@example.com",
		supporter_name: "Ren",
		started_at: 1765100000,
		current_period_end: 1767692000,
	},
}

describe("bmc webhook", () => {
	it("rejects a body signed with another secret, a changed body and a missing header", () => {
		const body = JSON.stringify(event)
		const sig = createHmac("sha256", "s1").update(body).digest("hex")
		expect(verifyBmcSignature(body, sig, "s1")).toBe(true)
		expect(verifyBmcSignature(body, sig, "s2")).toBe(false)
		expect(verifyBmcSignature(`${body} `, sig, "s1")).toBe(false)
		expect(verifyBmcSignature(body, null, "s1")).toBe(false)
	})

	it("ignores test-mode deliveries and non-membership events", () => {
		expect(parseMembershipEvent(JSON.stringify(event))?.membershipId).toBe("41827")
		expect(parseMembershipEvent(JSON.stringify({ ...event, live_mode: false }))).toBeNull()
		expect(parseMembershipEvent(JSON.stringify({ ...event, type: "donation.created" }))).toBeNull()
	})

	it("regression: a membership.paused event pauses even when data.status says active", () => {
		const paused = JSON.stringify({ ...event, type: "membership.paused" })
		expect(parseMembershipEvent(paused)?.status).toBe("paused")
	})
})
