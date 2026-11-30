import { describe, expect, it } from "vitest"
import { config } from "@/config"
import { clientIp, readBucket } from "./read-rate-limit"

describe("clientIp", () => {
	it("prefers CF-Connecting-IP, which Cloudflare overwrites", () => {
		expect(
			clientIp({
				"cf-connecting-ip": "1.2.3.4",
				"x-real-ip": "9.9.9.9",
				"x-forwarded-for": "8.8.8.8",
			})
		).toBe("1.2.3.4")
	})

	it("regression: ignores a spoofed first X-Forwarded-For entry", () => {
		expect(clientIp({ "x-forwarded-for": "  6.6.6.6 , 10.0.0.1, 1.2.3.4 " })).toBe("1.2.3.4")
	})

	it("uses a single X-Forwarded-For entry", () => {
		expect(clientIp({ "x-forwarded-for": "1.2.3.4" })).toBe("1.2.3.4")
	})

	it("prefers X-Real-IP over X-Forwarded-For when both present", () => {
		expect(clientIp({ "x-forwarded-for": "1.2.3.4", "x-real-ip": "9.9.9.9" })).toBe("9.9.9.9")
	})

	it("treats blank headers as absent and falls through to the next source", () => {
		expect(
			clientIp({ "cf-connecting-ip": "  ", "x-real-ip": "", "x-forwarded-for": "1.2.3.4" })
		).toBe("1.2.3.4")
	})

	it("trims the header it picks", () => {
		expect(clientIp({ "cf-connecting-ip": " 1.2.3.4 " })).toBe("1.2.3.4")
	})

	it("ignores empty X-Forwarded-For entries when picking the last hop", () => {
		expect(clientIp({ "x-forwarded-for": "6.6.6.6, 1.2.3.4, , " })).toBe("1.2.3.4")
	})

	it("returns 'unknown' when no header is set", () => {
		expect(clientIp({})).toBe("unknown")
	})

	it("returns 'unknown' for explicitly undefined values", () => {
		expect(clientIp({ "x-forwarded-for": undefined, "x-real-ip": undefined })).toBe("unknown")
	})
})

describe("readBucket", () => {
	it("gives same-origin SPA requests their own larger bucket", () => {
		expect(readBucket({ "x-forwarded-for": "1.2.3.4", "sec-fetch-site": "same-origin" })).toEqual({
			key: "spa:ip:1.2.3.4",
			scale: config.rateLimit.spaReadScale,
		})
	})

	it("keeps every other client on the shared per-IP bucket", () => {
		for (const site of ["cross-site", "same-site", "none", undefined]) {
			expect(readBucket({ "x-forwarded-for": "1.2.3.4", "sec-fetch-site": site })).toEqual({
				key: "ip:1.2.3.4",
				scale: 1,
			})
		}
	})
})
