import { createHash, randomBytes } from "node:crypto"
import { config } from "@/config"
import { touchDeviceKey } from "@/db/device-keys"
import type { Env } from "@/types"
import { SignJWT, importPKCS8 } from "jose"

type DeviceRef = { keyId: string; deviceKeyId: string }
type Scope = "unison" | "lyrics" | "refresh"
// Cache failures log keys. Never include a credential in the key.
export function deviceCacheKey(token: string) {
	return createHash("sha256").update(token).digest("hex")
}

// Every redemption checks the device, including already-issued read and access tokens.
export async function liveDevice(env: Env, ref: DeviceRef): Promise<boolean> {
	const row = await env.DB.prepare(
		`SELECT 1 AS active FROM identity_device_keys d JOIN users u ON u.key_id = d.key_id
   WHERE d.device_key_id = ? AND d.key_id = ? AND d.kind = 'device'
   AND d.revoked_at IS NULL AND u.banned_at IS NULL
   AND (d.p256_bound_at IS NULL OR d.p256_bound_at::bigint * 1000 < ?)`
	)
		.bind(ref.deviceKeyId, ref.keyId, config.identity.p256DistrustAt ?? Number.MAX_SAFE_INTEGER)
		.first()
	return !!row
}

async function storeJwt(env: Env, ref: DeviceRef, issuedAt: number, expiresAt: number) {
	if (!env.STORE_JWT_PRIVATE_KEY) return null
	const key = await importPKCS8(env.STORE_JWT_PRIVATE_KEY, "ES384")
	return new SignJWT({ scope: "themes", device: ref.deviceKeyId })
		.setProtectedHeader({ alg: "ES384", typ: "at+jwt" })
		.setIssuer("unison")
		.setAudience("theme-store")
		.setSubject(ref.keyId)
		.setIssuedAt(issuedAt)
		.setExpirationTime(expiresAt)
		.sign(key)
}

export async function issueDeviceSession(env: Env, { keyId, deviceKeyId }: DeviceRef) {
	const ref = { keyId, deviceKeyId }
	if (!(await liveDevice(env, ref))) return null
	const issuedAt = Math.floor(Date.now() / 1000)
	const { accessSeconds, refreshSeconds } = config.identity
	const expiresAt = issuedAt + accessSeconds
	const storeToken = await storeJwt(env, ref, issuedAt, expiresAt)
	async function mint(scope: Scope, ttl: number) {
		const token = randomBytes(32).toString("base64url")
		const record = { ...ref, issuedAt, expiresAt: issuedAt + ttl, scope }
		const prefix = scope === "refresh" ? "refresh:" : "access:"
		await env.CACHE.put(prefix + deviceCacheKey(token), JSON.stringify(record), {
			expirationTtl: ttl,
		})
		return token
	}
	const [accessToken, lyricsToken, refreshToken] = await Promise.all([
		mint("unison", accessSeconds),
		mint("lyrics", accessSeconds),
		mint("refresh", refreshSeconds),
		touchDeviceKey(env, deviceKeyId),
	])
	return { ...ref, accessToken, lyricsToken, storeToken, refreshToken, expiresAt }
}

export async function rotateDeviceSession(env: Env, token: string) {
	const raw = await env.CACHE.getDel(`refresh:${deviceCacheKey(token)}`)
	if (!raw) return null
	const record = JSON.parse(raw)
	if (record.scope !== "refresh" || record.expiresAt <= Date.now() / 1000) return null
	return issueDeviceSession(env, record)
}
