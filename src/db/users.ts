import { AVATAR_COLUMNS, AVATAR_JOINS, type AvatarRow, avatarUrlForRow } from "@/db/avatar-join"
import { invalidateCuratorLeaderboardCache } from "@/db/leaderboard"
import { recordKeyOrigin } from "@/db/key-origins"
import { invalidateCacheForSubmitter } from "@/db/lyrics"
import { freshKeyUntil } from "@/db/predicates"
import { isUniqueViolation, reusePlan } from "@/infra/database"
import { Logger } from "@/infra/logger"
import type { Env, User } from "@/types"
import { generatePetName } from "@/utils/petname"
import type { ClientOrigin } from "@/utils/read-rate-limit"

const log = new Logger("users")

export async function getOrCreateUser(
	env: Env,
	keyId: string,
	origin?: ClientOrigin
): Promise<User> {
	const existing = await getUserByKeyId(env, keyId)
	if (existing) return existing

	const created = await env.DB.prepare(
		"INSERT INTO users (key_id) VALUES (?) ON CONFLICT (key_id) DO NOTHING RETURNING *"
	)
		.bind(keyId)
		.first<User>()
	if (!created) {
		const raced = await getUserByKeyId(env, keyId)
		if (!raced) throw new Error("user vanished after a concurrent insert")
		return raced
	}

	if (origin) {
		await recordKeyOrigin(env, keyId, origin).catch((err) => {
			log.error("key origin write failed", { keyId, error: String(err) })
		})
	}
	return created
}

export async function getUserById(env: Env, userId: number): Promise<User | null> {
	return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<User>()
}

export async function userIdByKeyId(env: Env, keyId: string): Promise<number | null> {
	const row = await env.DB.prepare("SELECT id FROM users WHERE key_id = ?")
		.bind(keyId)
		.first<{ id: number }>()
	return row?.id ?? null
}

const ACCOUNT_BY_KEY = reusePlan(
	`SELECT u.id, ${freshKeyUntil("u")} AS fresh_until FROM users u WHERE u.key_id = ?`
)

export async function keyAccount(
	env: Env,
	keyId: string
): Promise<{ id: number; freshUntil: number | null } | null> {
	const row = await env.DB.prepare(ACCOUNT_BY_KEY)
		.bind(keyId)
		.first<{ id: number; fresh_until: number | null }>()
	if (!row) return null
	return { id: row.id, freshUntil: row.fresh_until == null ? null : Number(row.fresh_until) }
}

export async function getUserByKeyId(env: Env, keyId: string): Promise<User | null> {
	return env.DB.prepare("SELECT * FROM users WHERE key_id = ?").bind(keyId).first<User>()
}

export interface UserIdentity {
	displayName: string
	handle: string | null
	avatarUrl: string | null
}

// The handle is the lowercased nickname (a unique, indexed generated column). Users
// without a nickname have no reversible handle, so it is null and they keep /curator/:keyId.
export async function resolveIdentity(env: Env, keyId: string): Promise<UserIdentity> {
	const row = await env.DB.prepare(
		`SELECT u.nickname, u.nickname_lower, ${AVATAR_COLUMNS}
		 FROM users u
		 ${AVATAR_JOINS}
		 WHERE u.key_id = ?`
	)
		.bind(keyId)
		.first<IdentityRow>()
	return identityFromRow(keyId, row)
}

type IdentityRow = AvatarRow & { nickname: string | null; nickname_lower: string | null }

export const displayNameFor = (keyId: string, nickname: string | null | undefined): string =>
	nickname ?? generatePetName(keyId)

function identityFromRow(keyId: string, row: IdentityRow | null): UserIdentity {
	return {
		displayName: displayNameFor(keyId, row?.nickname),
		handle: row?.nickname_lower ?? null,
		avatarUrl: row ? avatarUrlForRow(row) : null,
	}
}

export interface Person extends UserIdentity {
	userId: number
	keyId: string
}

type PersonRow = IdentityRow & { id: number | string; key_id: string }

async function queryPeople(
	env: Env,
	column: "id" | "key_id",
	values: unknown[]
): Promise<Person[]> {
	if (values.length === 0) return []
	const rows = await env.DB.prepare(
		`SELECT u.id, u.key_id, u.nickname, u.nickname_lower, ${AVATAR_COLUMNS}
		 FROM users u
		 ${AVATAR_JOINS}
		 WHERE u.${column} = ANY(?)`
	)
		.bind([...new Set(values)])
		.all<PersonRow>()
	return rows.results.map((row) => ({
		userId: Number(row.id),
		keyId: row.key_id,
		...identityFromRow(row.key_id, row),
	}))
}

export async function resolvePeople(env: Env, userIds: number[]): Promise<Map<number, Person>> {
	const people = await queryPeople(env, "id", userIds)
	return new Map(people.map((p) => [p.userId, p]))
}

export async function resolvePeopleByKeyIds(
	env: Env,
	keyIds: string[]
): Promise<Map<string, Person>> {
	const people = await queryPeople(env, "key_id", keyIds)
	return new Map(people.map((p) => [p.keyId, p]))
}

export async function resolveDisplayName(env: Env, keyId: string): Promise<string> {
	return (await resolveIdentity(env, keyId)).displayName
}

export async function resolveKeyIdByHandle(env: Env, handle: string): Promise<string | null> {
	const row = await env.DB.prepare("SELECT key_id FROM users WHERE nickname_lower = ?")
		.bind(handle.toLowerCase())
		.first<{ key_id: string }>()
	return row?.key_id ?? null
}

export type SetNicknameResult = { ok: true } | { ok: false; reason: "TAKEN" }

export async function setNickname(
	env: Env,
	keyId: string,
	nickname: string
): Promise<SetNicknameResult> {
	const now = Math.floor(Date.now() / 1000)
	try {
		await env.DB.prepare("UPDATE users SET nickname = ?, nickname_updated_at = ? WHERE key_id = ?")
			.bind(nickname, now, keyId)
			.run()
	} catch (err) {
		if (isUniqueViolation(err)) {
			return { ok: false, reason: "TAKEN" }
		}
		throw err
	}
	await invalidateCacheForSubmitter(env, keyId)
	await invalidateCuratorLeaderboardCache(env)
	return { ok: true }
}

export async function clearNickname(env: Env, keyId: string): Promise<void> {
	const now = Math.floor(Date.now() / 1000)
	await env.DB.prepare("UPDATE users SET nickname = NULL, nickname_updated_at = ? WHERE key_id = ?")
		.bind(now, keyId)
		.run()
	await invalidateCacheForSubmitter(env, keyId)
	await invalidateCuratorLeaderboardCache(env)
}

export async function resolveAvatarUrl(env: Env, keyId: string): Promise<string | null> {
	return (await resolveIdentity(env, keyId)).avatarUrl
}

export async function setAvatarChoice(
	env: Env,
	keyId: string,
	type: "discord" | "preset" | "song",
	ref: string | null
): Promise<void> {
	const now = Math.floor(Date.now() / 1000)
	await env.DB.prepare(
		"UPDATE users SET avatar_type = ?, avatar_ref = ?, avatar_updated_at = ? WHERE key_id = ?"
	)
		.bind(type, ref, now, keyId)
		.run()
	await invalidateCuratorLeaderboardCache(env)
}

export async function clearAvatarChoice(env: Env, keyId: string): Promise<void> {
	const now = Math.floor(Date.now() / 1000)
	await env.DB.prepare(
		"UPDATE users SET avatar_type = NULL, avatar_ref = NULL, avatar_updated_at = ? WHERE key_id = ?"
	)
		.bind(now, keyId)
		.run()
	await invalidateCuratorLeaderboardCache(env)
}

export interface AccountSearchRow {
	id: number
	key_id: string
	nickname: string | null
	reputation: number
	discord_id: string | null
	discord_username: string | null
	submissions: number
	votes: number
	reports: number
	requests: number
}

const ACCOUNT_SEARCH_SQL = `
	SELECT
		u.id, u.key_id, u.nickname, u.reputation,
		dl.discord_id, dl.discord_username,
		(SELECT COUNT(*)::int FROM lyrics l WHERE l.submitter_id = u.id AND l.deleted_at IS NULL) AS submissions,
		(SELECT COUNT(*)::int FROM votes v WHERE v.user_id = u.id) AS votes,
		(SELECT COUNT(*)::int FROM reports r WHERE r.user_id = u.id) AS reports,
		(SELECT COUNT(*)::int FROM lyrics_requests lr
			WHERE lr.requester_id = u.key_id AND lr.requester_type = 'extension') AS requests
	FROM users u
	LEFT JOIN discord_links dl ON dl.key_id = u.key_id
	WHERE u.key_id = ?
		OR u.key_id ILIKE ? || '%'
		OR u.id = ?
		OR u.nickname_lower LIKE '%' || LOWER(?) || '%'
		OR dl.discord_id = ?
		OR dl.discord_username ILIKE '%' || ? || '%'
	ORDER BY (u.key_id = ?) DESC, (u.key_id ILIKE ? || '%') DESC, u.reputation DESC NULLS LAST
	LIMIT ?
`

export async function searchAccounts(
	env: Env,
	query: string,
	limit: number
): Promise<AccountSearchRow[]> {
	const q = query.trim()
	const idMatch = /^\d{1,9}$/.test(q) ? Number.parseInt(q, 10) : null
	const { results } = await env.DB.prepare(ACCOUNT_SEARCH_SQL)
		.bind(q, q, idMatch, q, q, q, q, q, limit)
		.all<AccountSearchRow>()
	return results
}

export async function updateUserAvgVote(env: Env, userId: number): Promise<void> {
	await env.DB.prepare(
		`
		UPDATE users SET
			avg_vote = COALESCE((SELECT AVG(vote) FROM votes WHERE user_id = ?), 0),
			vote_count = (SELECT COUNT(*) FROM votes WHERE user_id = ?)
		WHERE id = ?
		`
	)
		.bind(userId, userId, userId)
		.run()
}
