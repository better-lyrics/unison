import { afterEach, describe, expect, it, vi } from "vitest"
import { activeSubscriptions } from "./bmc"

const page = {
	current_page: 1,
	data: [
		{
			subscription_id: 1147015,
			subscription_cancelled_on: null,
			subscription_created_on: "2026-11-26 20:37:42",
			subscription_updated_on: "2026-11-26 20:37:42",
			subscription_current_period_start: "2026-11-26 20:37:38",
			subscription_current_period_end: "2026-12-26 20:37:38",
			subscription_coffee_price: "5.430",
			subscription_is_cancelled: null,
			subscription_is_cancelled_at_period_end: null,
			membership_level_id: 347723,
			is_paused: 0,
			payer_email: "listener@example.com",
			payer_name: "Listener",
		},
	],
	first_page_url: "https://developers.buymeacoffee.com/api/v1/subscriptions?page=1",
	from: 1,
	last_page: 1,
	next_page_url: null,
	per_page: 5,
	prev_page_url: null,
	to: 1,
	total: 1,
}

describe("activeSubscriptions", () => {
	afterEach(() => vi.unstubAllGlobals())

	it("regression: reads a real BMC page, whose page and items carry extra fields", async () => {
		vi.stubGlobal("fetch", async () => new Response(JSON.stringify(page)))
		const counters = { invalid: 0 }
		const seen = []
		for await (const s of activeSubscriptions("token", counters)) seen.push(s)
		expect(counters.invalid).toBe(0)
		expect(seen).toEqual([
			{
				fetchedAt: expect.any(Number),
				membershipId: "1147015",
				status: "active",
				paused: false,
				levelId: "347723",
				name: "Listener",
				startedAt: Date.UTC(2026, 10, 26, 20, 37, 42) / 1000,
				updatedAt: Date.UTC(2026, 10, 26, 20, 37, 42) / 1000,
				currentPeriodEnd: Date.UTC(2026, 11, 26, 20, 37, 38) / 1000,
			},
		])
	})

	it("counts an oversized membership id as invalid instead of storing it", async () => {
		const long = { ...page, data: [{ ...page.data[0], subscription_id: "9".repeat(300) }] }
		vi.stubGlobal("fetch", async () => new Response(JSON.stringify(long)))
		const counters = { invalid: 0 }
		for await (const _ of activeSubscriptions("token", counters)) throw new Error("yielded")
		expect(counters.invalid).toBe(1)
	})
})
