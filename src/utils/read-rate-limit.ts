import { timingSafeEqual } from "node:crypto"
import { config } from "@/config"
import type { Env } from "@/types"
import { isBlyricsApiRequest } from "@/utils/blyrics-api-auth"
import { Elysia } from "elysia"

const EDGE_SECRET_HEADER = "x-edge-secret"
const EDGE_CLIENT_IP_HEADER = "x-edge-client-ip"
const EDGE_ASN_HEADER = "x-edge-asn"
const EDGE_VERDICT_HEADER = "x-edge-verdict"

type RequestHeaders = Record<string, string | undefined>

export interface ClientOrigin {
	ip: string
	asn: number | null
	edge: boolean | null
	flagged: boolean
}

function forwardedIp(headers: RequestHeaders): string {
	const hops = (headers["x-forwarded-for"] ?? "")
		.split(",")
		.map((hop) => hop.trim())
		.filter(Boolean)
	return (
		headers["cf-connecting-ip"]?.trim() || headers["x-real-ip"]?.trim() || hops.at(-1) || "unknown"
	)
}

function matchesEdgeSecret(provided: string | undefined, secret: string): boolean {
	if (!provided) return false
	const a = Buffer.from(provided)
	const b = Buffer.from(secret)
	return a.length === b.length && timingSafeEqual(a, b)
}

function parseAsn(raw: string | undefined): number | null {
	const asn = Number(raw?.trim())
	return Number.isSafeInteger(asn) && asn > 0 ? asn : null
}

export function clientOrigin(headers: RequestHeaders, edgeSecret?: string | null): ClientOrigin {
	if (!edgeSecret) return { ip: forwardedIp(headers), asn: null, edge: null, flagged: false }
	if (!matchesEdgeSecret(headers[EDGE_SECRET_HEADER], edgeSecret)) {
		return { ip: forwardedIp(headers), asn: null, edge: false, flagged: false }
	}
	return {
		ip: headers[EDGE_CLIENT_IP_HEADER]?.trim() || forwardedIp(headers),
		asn: parseAsn(headers[EDGE_ASN_HEADER]),
		edge: true,
		flagged: headers[EDGE_VERDICT_HEADER]?.trim() === "1",
	}
}

export function clientIp(headers: RequestHeaders, edgeSecret?: string | null): string {
	return clientOrigin(headers, edgeSecret).ip
}

export function readBucket(
	headers: RequestHeaders,
	edgeSecret?: string | null
): {
	key: string
	scale: number
} {
	const ip = clientIp(headers, edgeSecret)
	return headers["sec-fetch-site"] === "same-origin"
		? { key: `spa:ip:${ip}`, scale: config.rateLimit.spaReadScale }
		: { key: `ip:${ip}`, scale: 1 }
}

export const readRateLimit = new Elysia({ name: "read-rate-limit" }).onBeforeHandle(
	{ as: "scoped" },
	async (ctx) => {
		const env = (ctx as unknown as { env: Env }).env
		const headers = ctx.headers as Record<string, string | undefined>
		if (isBlyricsApiRequest(headers, env)) return
		const { success } = await env.READ_RATE_LIMITER.limit(
			readBucket(headers, env.EDGE_SHARED_SECRET)
		)
		if (!success) {
			ctx.set.status = 429
			return { success: false, error: "Rate limited. Try again later." }
		}
	}
)
