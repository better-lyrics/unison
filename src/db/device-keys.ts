import { NOW_EPOCH } from "@/db/predicates"
import type { D1Compat } from "@/infra/database"
import type { Env } from "@/types"
import type { BoundVia, EcPublicJwk } from "@/utils/identity-v2"

export type DeviceKind = "device" | "export"

export interface DeviceKeyRow {
	device_key_id: string
	key_id: string
	kind: DeviceKind
	label: string | null
	ec_public_key: string
	pq_public_key: string
	bound_via: BoundVia
	vouched_by: string | null
	bound_at: number
	p256_bound_at: number | null
	last_used_at: number | null
	revoked_at: number | null
}

export interface DeviceKey {
	deviceKeyId: string
	keyId: string
	kind: DeviceKind
	label: string | null
	ecPublicKey: EcPublicJwk
	pqPublicKey: string
	boundVia: BoundVia
	boundAt: number
	/** When the P-256 voucher at the root of this key's chain bound it, in seconds; null if none. */
	p256BoundAt: number | null
	lastUsedAt: number | null
	revokedAt: number | null
}

function toDeviceKey(row: DeviceKeyRow): DeviceKey {
	return {
		deviceKeyId: row.device_key_id,
		keyId: row.key_id,
		kind: row.kind,
		label: row.label,
		ecPublicKey: JSON.parse(row.ec_public_key) as EcPublicJwk,
		pqPublicKey: row.pq_public_key,
		boundVia: row.bound_via,
		boundAt: row.bound_at,
		p256BoundAt: row.p256_bound_at,
		lastUsedAt: row.last_used_at,
		revokedAt: row.revoked_at,
	}
}

type Db = Pick<Env, "DB">

export async function getDeviceKey(env: Db, deviceKeyId: string): Promise<DeviceKey | null> {
	const row = await env.DB.prepare("SELECT * FROM identity_device_keys WHERE device_key_id = ?")
		.bind(deviceKeyId)
		.first<DeviceKeyRow>()
	return row ? toDeviceKey(row) : null
}

export async function listDeviceKeys(env: Db, keyId: string): Promise<DeviceKey[]> {
	const rows = await env.DB.prepare(
		"SELECT * FROM identity_device_keys WHERE key_id = ? ORDER BY bound_at, device_key_id"
	)
		.bind(keyId)
		.all<DeviceKeyRow>()
	return rows.results.map(toDeviceKey)
}

export async function hasDeviceKeys(env: Db, keyId: string): Promise<boolean> {
	const row = await env.DB.prepare(
		"SELECT 1 AS one FROM identity_device_keys WHERE key_id = ? LIMIT 1"
	)
		.bind(keyId)
		.first<{ one: number }>()
	return row !== null
}

/** Dormant browsers free a slot without losing their key. Export keys count until revoked. */
export async function countActive(
	env: Db,
	keyId: string,
	kind: DeviceKind,
	inactivitySec: number
): Promise<number> {
	const live =
		kind === "device"
			? `AND COALESCE(last_used_at, bound_at) + ${inactivitySec} >= ${NOW_EPOCH}`
			: ""
	const row = await env.DB.prepare(
		`SELECT COUNT(*)::INTEGER AS n FROM identity_device_keys
		WHERE key_id = ? AND kind = ? AND revoked_at IS NULL ${live}`
	)
		.bind(keyId, kind)
		.first<{ n: number }>()
	return row?.n ?? 0
}

export interface NewDeviceKey {
	deviceKeyId: string
	keyId: string
	kind: DeviceKind
	label: string | null
	ecPublicKey: EcPublicJwk
	pqPublicKey: string
	boundVia: BoundVia
	vouchedBy: string | null
	boundAt: number
	p256BoundAt: number | null
	ipHash: string | null
	asn: number | null
}

export async function insertDeviceKey(env: Db, key: NewDeviceKey): Promise<void> {
	await env.DB.prepare(
		`INSERT INTO identity_device_keys
		(device_key_id, key_id, kind, label, ec_public_key, pq_public_key, bound_via, vouched_by,
			bound_at, p256_bound_at, bound_ip_hash, bound_asn)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	)
		.bind(
			key.deviceKeyId,
			key.keyId,
			key.kind,
			key.label,
			JSON.stringify(key.ecPublicKey),
			key.pqPublicKey,
			key.boundVia,
			key.vouchedBy,
			key.boundAt,
			key.p256BoundAt,
			key.ipHash,
			key.asn
		)
		.run()
}

/** Serializes binds for one identity so the device cap holds under concurrent requests. */
export async function lockIdentity(tx: D1Compat, keyId: string): Promise<void> {
	await tx.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").bind(`identity:${keyId}`).run()
}

/** Last use, at most once an hour per key so writes don't each cost an UPDATE. */
export async function touchDeviceKey(env: Db, deviceKeyId: string): Promise<void> {
	await env.DB.prepare(
		`UPDATE identity_device_keys SET last_used_at = ${NOW_EPOCH}
		WHERE device_key_id = ? AND (last_used_at IS NULL OR last_used_at < ${NOW_EPOCH} - 3600)`
	)
		.bind(deviceKeyId)
		.run()
}

export async function revokeDeviceKey(
	env: Db,
	keyId: string,
	deviceKeyId: string,
	revokedBy: string
): Promise<boolean> {
	const rows = await env.DB.prepare(
		`UPDATE identity_device_keys SET revoked_at = ${NOW_EPOCH}, revoked_by = ?
		WHERE device_key_id = ? AND key_id = ? AND revoked_at IS NULL RETURNING 1`
	)
		.bind(revokedBy, deviceKeyId, keyId)
		.all()
	return rows.results.length > 0
}
