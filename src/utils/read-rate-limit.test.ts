import { config } from "@/config"
import { describe, expect, it } from "vitest"
import { clientIp, clientOrigin, readBucket } from "./read-rate-limit"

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

describe("clientOrigin", () => {
	const secret = "edge-shared-secret-value"
	const forwarded = {
		"cf-connecting-ip": "9.9.9.9",
		"x-forwarded-for": "8.8.8.8, 7.7.7.7",
		"x-edge-client-ip": "203.0.113.7",
		"x-edge-asn": "64500",
	}

	it("trusts the edge client IP and ASN only when the edge secret matches", () => {
		expect(clientOrigin({ ...forwarded, "x-edge-secret": secret }, secret)).toEqual({
			ip: "203.0.113.7",
			asn: 64500,
			edge: true,
			flagged: false,
		})
	})

	it("reads the edge flag only when the edge secret matches", () => {
		const marked = { ...forwarded, "x-edge-verdict": "1" }
		expect(clientOrigin({ ...marked, "x-edge-secret": secret }, secret).flagged).toBe(true)
		for (const value of ["0", "false", ""]) {
			const sent = { ...forwarded, "x-edge-verdict": value, "x-edge-secret": secret }
			expect(clientOrigin(sent, secret).flagged).toBe(false)
		}
		for (const sent of ["edge-shared-secret-valuX", undefined]) {
			expect(clientOrigin({ ...marked, "x-edge-secret": sent }, secret).flagged).toBe(false)
		}
		expect(clientOrigin({ ...marked, "x-edge-secret": secret }, null).flagged).toBe(false)
	})

	it("falls back to the forwarded headers and marks the request when the edge secret is wrong or missing", () => {
		for (const sent of ["edge-shared-secret-valuX", undefined]) {
			expect(clientOrigin({ ...forwarded, "x-edge-secret": sent }, secret)).toEqual({
				ip: "9.9.9.9",
				asn: null,
				edge: false,
				flagged: false,
			})
		}
	})

	it("ignores edge headers entirely while no secret is configured", () => {
		expect(clientOrigin({ ...forwarded, "x-edge-secret": secret }, null)).toEqual({
			ip: "9.9.9.9",
			asn: null,
			edge: null,
			flagged: false,
		})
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
