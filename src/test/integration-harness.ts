import { readFileSync } from "node:fs"
import { config } from "@/config"
import { submitLyrics } from "@/db/lyrics"
import { D1Compat } from "@/infra/database"
import type { Env, LyricsFormat } from "@/types"
import { validateLyricContent } from "@/utils/validate-lyrics"
import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"

export const describeIntegration = process.env.RUN_INTEGRATION === "1" ? describe : describe.skip

export const BOT_SECRET = "integration-bot-secret"

export function scoreEveryCountedVote(): void {
	const from = config.standing.scoredVotesFrom
	beforeAll(() => {
		Object.assign(config.standing, { scoredVotesFrom: 2_147_483_647 })
	})
	afterAll(() => {
		Object.assign(config.standing, { scoredVotesFrom: from })
	})
}

export function makeMemoryCache() {
	const store = new Map<string, string>()
	const sets = new Map<string, Set<string>>()
	return {
		store,
		sets,
		async get(key: string) {
			return store.get(key) ?? null
		},
		async put(key: string, value: string) {
			store.set(key, value)
		},
		async delete(key: string) {
			store.delete(key)
		},
		async getDel(key: string) {
			const value = store.get(key) ?? null
			store.delete(key)
			return value
		},
		async keys(pattern: string) {
			const prefix = pattern.replace(/\*$/, "")
			return [...store.keys()].filter((key) => key.startsWith(prefix))
		},
		async setNX(key: string, value: string) {
			if (store.has(key)) return false
			store.set(key, value)
			return true
		},
		async bumpVersion(key: string, atLeast: number) {
			const next = Math.max(Number(store.get(key) ?? 0) + 1, Math.floor(atLeast))
			store.set(key, String(next))
			return next
		},
		async sAdd(key: string, members: readonly string[]) {
			const set = sets.get(key) ?? new Set<string>()
			for (const member of members) set.add(member)
			sets.set(key, set)
			return true
		},
		async sCard(key: string) {
			return sets.get(key)?.size ?? 0
		},
		async sClaim(from: string, to: string, count: number) {
			const source = sets.get(from)
			if (!source) return []
			const claimed = [...source].slice(0, count)
			const target = sets.get(to) ?? new Set<string>()
			for (const member of claimed) {
				source.delete(member)
				target.add(member)
			}
			sets.set(to, target)
			return claimed
		},
		async sMoveAll(from: string, to: string) {
			const source = sets.get(from)
			if (!source) return 0
			const target = sets.get(to) ?? new Set<string>()
			for (const member of source) target.add(member)
			sets.set(to, target)
			sets.delete(from)
			return source.size
		},
		async sRem(key: string, members: readonly string[]) {
			const set = sets.get(key)
			for (const member of members) set?.delete(member)
			return true
		},
		async putIfNewer<T extends { version: number }>(key: string, value: T) {
			const current = store.get(key)
			if (current && Number(JSON.parse(current).version) >= value.version) return false
			store.set(key, JSON.stringify(value))
			return true
		},
	}
}

export type MemoryCache = ReturnType<typeof makeMemoryCache>

export function makeOpenLimiter() {
	return {
		async limit() {
			return { success: true }
		},
	}
}

export interface IntegrationDb {
	pool: pg.Pool
	cache: MemoryCache
	env: Env
}

export async function openIntegrationDb(): Promise<IntegrationDb> {
	const url = process.env.INTEGRATION_DATABASE_URL ?? process.env.DATABASE_URL
	if (!url) throw new Error("INTEGRATION_DATABASE_URL or DATABASE_URL is required")
	const pool = new pg.Pool({ connectionString: url })
	await pool.query(readFileSync(new URL("../../schema.sql", import.meta.url), "utf-8"))
	const cache = makeMemoryCache()
	const limiter = makeOpenLimiter()
	const env = {
		DB: new D1Compat(pool),
		CACHE: cache,
		RATE_LIMITER: limiter,
		READ_RATE_LIMITER: limiter,
		CACHE_TTL_SECONDS: "300",
		DUMPS_ENABLED: false,
		DUMP_PUBLIC_BASE_URL: "",
		DUMP_DATABASE_URL: null,
		B2: null,
		CDN: null,
		BUTLER_BOT_SECRET: BOT_SECRET,
	} as unknown as Env
	return { pool, cache, env }
}

export interface TransactionHooks {
	before?: () => Promise<unknown>
	after?: () => Promise<unknown>
}

// Changes state between a save's unlocked pass and its locked transaction.
export class InterleavedDb extends D1Compat {
	transactions = 0

	constructor(
		pool: pg.Pool,
		private readonly hooks: TransactionHooks
	) {
		super(pool)
	}

	override async transaction<T>(fn: (tx: D1Compat) => Promise<T>): Promise<T> {
		this.transactions++
		await this.hooks.before?.()
		try {
			return await super.transaction(fn)
		} finally {
			await this.hooks.after?.()
		}
	}
}

export async function holdRowLock(
	pool: pg.Pool,
	sql: string,
	params: unknown[]
): Promise<() => Promise<void>> {
	const client = await pool.connect()
	await client.query("BEGIN")
	await client.query(sql, params)
	return async () => {
		await client.query("ROLLBACK")
		client.release()
	}
}

export async function waitForLockWaiters(pool: pg.Pool, count: number): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const { rows } = await pool.query<{ n: number }>(
			`SELECT COUNT(*)::INTEGER AS n FROM pg_stat_activity
			 WHERE datname = current_database() AND wait_event_type = 'Lock'`
		)
		if (rows[0].n >= count) return
		await new Promise((resolve) => setTimeout(resolve, 25))
	}
	throw new Error(`expected ${count} transactions waiting on a lock`)
}

export async function wipeCouncilTables(pool: pg.Pool): Promise<void> {
	await pool.query("DELETE FROM report_case_votes")
	await pool.query("DELETE FROM report_cases")
	await pool.query("DELETE FROM metadata_votes")
	await pool.query("DELETE FROM metadata_proposals")
	await pool.query("DELETE FROM applicant_opinions")
	await pool.query("DELETE FROM council_bookmarks")
	await pool.query("DELETE FROM council_events")
	await pool.query(
		"UPDATE exam_session SET decided_by_user_id = NULL WHERE decided_by_user_id IS NOT NULL"
	)
}

export async function wipeRevisionData(db: IntegrationDb): Promise<void> {
	await wipeCouncilTables(db.pool)
	await db.pool.query("DELETE FROM badge_awards")
	await db.pool.query("DELETE FROM rejections")
	await db.pool.query("DELETE FROM boosts")
	await db.pool.query("DELETE FROM committee_members")
	await db.pool.query("DELETE FROM contribution_events")
	await db.pool.query("DELETE FROM request_fulfillments")
	await db.pool.query("DELETE FROM provider_entries")
	await db.pool.query("DELETE FROM votes")
	await db.pool.query("DELETE FROM reports")
	await db.pool.query("DELETE FROM lyrics")
	await db.pool.query(
		"UPDATE users SET vote_strike_id = NULL, ban_cohort_id = NULL WHERE vote_strike_id IS NOT NULL OR ban_cohort_id IS NOT NULL"
	)
	await db.pool.query("DELETE FROM vote_strike_holds")
	await db.pool.query("DELETE FROM vote_strikes")
	await db.pool.query("DELETE FROM users")
	db.cache.store.clear()
	db.cache.sets.clear()
}

export async function seedUser(
	db: IntegrationDb,
	keyId: string,
	createdAt = 1_700_000_000
): Promise<number> {
	const { rows } = await db.pool.query<{ id: number }>(
		"INSERT INTO users (key_id, created_at) VALUES ($1, $2) RETURNING id",
		[keyId, createdAt]
	)
	return rows[0].id
}

export async function seedCouncilMember(db: IntegrationDb, keyId: string): Promise<number> {
	const id = await seedUser(db, keyId)
	await db.pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')", [id])
	return id
}

let confirmerSeq = 0

export async function seedVerdictConfirmer(
	pool: pg.Pool,
	lyricsId: number,
	vote: 1 | -1,
	castAt = 2_100_000_000
): Promise<number> {
	const { rows } = await pool.query<{ id: number }>(
		"INSERT INTO users (key_id, created_at) VALUES ($1, 1500000000) RETURNING id",
		[`verdict-confirmer-${process.pid}-${++confirmerSeq}`]
	)
	await pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')", [
		rows[0].id,
	])
	await pool.query(
		"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at) VALUES ($1, $2, $3, 0, 1600000000, $4)",
		[lyricsId, rows[0].id, vote, castAt]
	)
	return rows[0].id
}

export function seedSession(db: IntegrationDb, token: string, keyId: string): void {
	const issuedAt = Math.floor(Date.now() / 1000)
	db.cache.store.set(
		`session:${token}`,
		JSON.stringify({ keyId, issuedAt, expiresAt: issuedAt + 600 })
	)
}

export async function seedLyric(
	db: IntegrationDb,
	submitterId: number,
	opts: {
		lyrics: string
		format: LyricsFormat
		videoId?: string
		language?: string
		album?: string
	}
): Promise<number> {
	const validated = validateLyricContent(opts.lyrics, opts.format)
	if (!validated.ok) throw new Error(`fixture failed validation: ${validated.code}`)
	const result = await submitLyrics(
		db.env,
		{
			videoId: opts.videoId ?? "HsBfV2A5dUY",
			song: "Amazing Grace",
			artist: "Traditional",
			album: opts.album,
			duration: 90,
			lyrics: validated.lyrics,
			format: validated.format,
			syncType: validated.syncType,
			language: opts.language ?? "en",
		},
		submitterId
	)
	if (!result.created) throw new Error("seed lyric was not created")
	return result.id
}

let legacySeq = 0

export async function insertLegacyLyric(
	db: IntegrationDb,
	submitterId: number,
	opts: {
		lyrics: string
		format?: LyricsFormat
		syncType?: "richsync" | "linesync" | "plain"
		language?: string | null
		album?: string
		deleted?: boolean
	}
): Promise<number> {
	legacySeq++
	const { rows } = await db.pool.query<{ id: number }>(
		`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics,
			format, sync_type, language, submitter_id, created_at, updated_at,
			deleted_at, deleted_by_user_id, deleted_by_role, album)
		 VALUES ($1, 'Amazing Grace', 'Traditional', 90, 'amazing grace', 'traditional', $2,
			$3, $4, $5, $6, 1700000000, 1700000000, $7, $8, $9, $10)
		 RETURNING id`,
		[
			`legacy${legacySeq}`,
			opts.lyrics,
			opts.format ?? "lrc",
			opts.syncType ?? "linesync",
			opts.language === undefined ? "en" : opts.language,
			submitterId,
			opts.deleted ? 1700000100 : null,
			opts.deleted ? submitterId : null,
			opts.deleted ? "submitter" : null,
			opts.album ?? null,
		]
	)
	return rows[0].id
}
