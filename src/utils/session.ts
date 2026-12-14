import { config } from "@/config"
import { userIdByKeyId } from "@/db/users"
import type { Env } from "@/types"
import { deviceCacheKey, liveDevice } from "./device-session"

interface SessionRecord {
	keyId: string
	issuedAt: number
	expiresAt: number
}

const SESSION_PREFIX = "session:"

export function generateSessionToken(): string {
	const bytes = new Uint8Array(32)
	crypto.getRandomValues(bytes)
	let bin = ""
	for (const b of bytes) bin += String.fromCharCode(b)
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export async function createSession(
	env: Env,
	keyId: string
): Promise<{ token: string; expiresAt: number }> {
	const token = generateSessionToken()
	const ttl = config.auth.session.ttlSeconds
	const issuedAt = Math.floor(Date.now() / 1000)
	const expiresAt = issuedAt + ttl
	const record: SessionRecord = { keyId, issuedAt, expiresAt }
	await env.CACHE.put(`${SESSION_PREFIX}${token}`, JSON.stringify(record), {
		expirationTtl: ttl,
	})
	return { token, expiresAt }
}

export async function getSession(
	env: Env,
	token: string,
	purpose: "unison" | "lyrics" = "unison"
): Promise<SessionRecord | null> {
	const raw =
		(await env.CACHE.get(`access:${deviceCacheKey(token)}`)) ??
		(await env.CACHE.get(SESSION_PREFIX + token))
	if (!raw) return null
	let record: SessionRecord & { scope?: string; deviceKeyId?: string }
	try {
		record = JSON.parse(raw)
	} catch {
		return null
	}
	if (!record?.keyId || record.expiresAt <= Date.now() / 1000) return null
	if (record.scope === undefined) return record
	if ((record.scope !== purpose && record.scope !== "unison") || !record.deviceKeyId) return null
	return (await liveDevice(env, { keyId: record.keyId, deviceKeyId: record.deviceKeyId }))
		? record
		: null
}

export function bearerToken(authorization: string | undefined): string | null {
	if (!authorization?.startsWith("Bearer ")) return null
	const token = authorization.slice(7).trim()
	return token.length > 0 ? token : null
}

/**
 * The key behind an `Authorization: Bearer` session. `invalid` is set when a token was sent but names
 * no live session (expired, revoked or made up), so a caller that relies on the session can say so.
 */
export async function bearerSession(
	env: Env,
	authorization: string | undefined,
	purpose: "unison" | "lyrics" = "unison"
): Promise<{ keyId: string | null; invalid: boolean }> {
	const token = bearerToken(authorization)
	if (!token) return { keyId: null, invalid: false }
	const keyId = (await getSession(env, token, purpose))?.keyId ?? null
	return { keyId, invalid: keyId === null }
}

export async function bearerKeyId(
	env: Env,
	authorization: string | undefined
): Promise<string | null> {
	const token = bearerToken(authorization)
	if (!token) return null
	return (await getSession(env, token))?.keyId ?? null
}

export async function bearerUserId(
	env: Env,
	authorization: string | undefined
): Promise<number | null> {
	const keyId = await bearerKeyId(env, authorization)
	return keyId ? userIdByKeyId(env, keyId) : null
}

export async function deleteSession(env: Env, token: string): Promise<void> {
	await env.CACHE.delete(`access:${deviceCacheKey(token)}`)
	await env.CACHE.delete(`${SESSION_PREFIX}${token}`)
}
