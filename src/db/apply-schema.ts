import { setTimeout as sleep } from "node:timers/promises"
import { config } from "@/config"
import { sha256Hex } from "@/utils/hash"
import { splitStatements } from "@/utils/sql-statements"
import type pg from "pg"

const { deadlockTimeoutMs, lockTimeoutMs, lockAttempts, lockRetryMs } = config.schema

const LOCK_NOT_AVAILABLE = "55P03"
const DEADLOCK_DETECTED = "40P01"

const lostLockRace = (err: unknown) =>
	[LOCK_NOT_AVAILABLE, DEADLOCK_DETECTED].includes((err as { code?: string }).code ?? "")

async function runStatement(client: pg.PoolClient, statement: string): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await client.query(statement)
			return
		} catch (err) {
			if (attempt >= lockAttempts || !lostLockRace(err)) {
				throw new Error(`${(err as Error).message}, in: ${statement.slice(0, 120)}`, { cause: err })
			}
			await sleep(lockRetryMs)
		}
	}
}

/**
 * Applies the schema unless this exact text was the last one applied. Each statement commits on its
 * own, so live queries never wait on more than one table; every statement must be safe to rerun.
 */
export async function applySchema(pool: pg.Pool, schema: string): Promise<boolean> {
	const hash = sha256Hex(schema)
	const client = await pool.connect()
	try {
		await client.query("SELECT pg_advisory_lock(hashtext('schema-migration'))")
		await client.query(
			"CREATE TABLE IF NOT EXISTS schema_state (id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id), hash TEXT NOT NULL)"
		)
		const { rows } = await client.query<{ hash: string }>("SELECT hash FROM schema_state")
		if (rows[0]?.hash === hash) return false

		await client.query("SELECT set_config('lock_timeout', $1, false)", [String(lockTimeoutMs)])
		await client.query(
			`SELECT set_config('deadlock_timeout', $1, false)
			WHERE (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)`,
			[String(deadlockTimeoutMs)]
		)
		for (const statement of splitStatements(schema)) await runStatement(client, statement)
		await client.query(
			"INSERT INTO schema_state (hash) VALUES ($1) ON CONFLICT (id) DO UPDATE SET hash = EXCLUDED.hash",
			[hash]
		)
		return true
	} finally {
		client.release(true)
	}
}
