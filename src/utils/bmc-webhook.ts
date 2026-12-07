import { createHmac, timingSafeEqual } from "node:crypto"
import type { MembershipState } from "@/db/supporter-standing"

const MEMBERSHIP_EVENTS = new Set([
	"membership.started",
	"membership.updated",
	"membership.cancelled",
	"membership.paused",
])

const NUMERIC = /^\d+(\.\d+)?$/
const BMC_DATETIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/

export function verifyBmcSignature(raw: string, header: string | null, secret: string): boolean {
	if (!header) return false
	const expected = Buffer.from(createHmac("sha256", secret).update(raw).digest("hex"))
	const given = Buffer.from(header.trim().toLowerCase())
	return given.length === expected.length && timingSafeEqual(given, expected)
}

const MAX_EPOCH = 2_147_483_647

const MAX_MEMBERSHIP_ID_LENGTH = 255

function boundedSeconds(seconds: number): number | null {
	if (!Number.isFinite(seconds) || seconds < 0) return null
	const whole = Math.floor(seconds)
	return whole > MAX_EPOCH ? null : whole
}

function epochFromNumber(n: number): number | null {
	return boundedSeconds(n >= 1e12 ? n / 1000 : n)
}

export function toEpoch(value: unknown): number | null {
	if (typeof value === "number") return epochFromNumber(value)
	if (typeof value !== "string") return null
	const s = value.trim()
	if (NUMERIC.test(s)) return epochFromNumber(Number(s))
	const bmc = BMC_DATETIME.exec(s)
	const ms = bmc
		? Date.parse(`${bmc[1]}-${bmc[2]}-${bmc[3]}T${bmc[4]}:${bmc[5]}:${bmc[6]}Z`)
		: Date.parse(s)
	return Number.isNaN(ms) ? null : boundedSeconds(ms / 1000)
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v)

const stringOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null)

const isTrue = (v: unknown): boolean => v === true || v === "true"

const hasNul = (v: unknown): boolean => typeof v === "string" && v.includes("\u0000")

function parseJson(raw: string): unknown {
	try {
		return JSON.parse(raw)
	} catch {
		return null
	}
}

export function parseMembershipEvent(raw: string): MembershipState | null {
	const envelope = parseJson(raw)
	if (!isRecord(envelope)) return null
	if (typeof envelope.type !== "string" || !MEMBERSHIP_EVENTS.has(envelope.type)) return null
	if (envelope.live_mode !== true) return null
	const data = envelope.data
	if (!isRecord(data)) return null
	if (typeof data.id !== "number" && typeof data.id !== "string") return null
	if (typeof data.status !== "string") return null
	const membershipId = String(data.id)
	if (membershipId === "" || membershipId.length > MAX_MEMBERSHIP_ID_LENGTH) return null
	const text = [
		data.id,
		data.status,
		data.supporter_email,
		data.supporter_name,
		data.membership_level_name,
	]
	if (text.some(hasNul)) return null
	const eventAt = toEpoch(envelope.created)
	if (eventAt === null) return null
	return {
		membershipId,
		email: stringOrNull(data.supporter_email),
		name: stringOrNull(data.supporter_name),
		levelName: stringOrNull(data.membership_level_name),
		status:
			envelope.type === "membership.paused" || isTrue(data.paused) || data.status === "paused"
				? "paused"
				: data.status,
		startedAt: toEpoch(data.started_at),
		currentPeriodEnd: toEpoch(data.current_period_end),
		eventAt,
	}
}
