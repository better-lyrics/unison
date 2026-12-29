import { createHash } from "node:crypto"
import pg from "pg"

const { Pool } = pg

let pool: pg.Pool | null = null

export function getPool(databaseUrl: string): pg.Pool {
	if (!pool) {
		pool = new Pool({
			connectionString: databaseUrl,
			max: 30,
			idleTimeoutMillis: 30_000,
			connectionTimeoutMillis: 5_000,
			allowExitOnIdle: true,
			// Compiling a plan costs more than every query here saves by it, up to seconds on small reads.
			options: "-c jit=off",
		})
		pool.on("error", (err) => {
			console.error("pg pool idle client error", err.message)
		})
	}
	return pool
}

export async function closePool(): Promise<void> {
	if (pool) {
		await pool.end()
		pool = null
	}
}

type Queryable = pg.Pool | pg.PoolClient

function numberPlaceholders(sql: string): string {
	let idx = 0
	return sql.replace(/\?/g, () => `$${++idx}`)
}

const reusedPlans = new Map<string, { name: string; text: string }>()

/**
 * Lets each pool connection plan this read once instead of on every call. Each distinct text stays in
 * server memory per connection, so pass only constant SQL, never text built from request data.
 */
export function reusePlan(sql: string): string {
	if (!reusedPlans.has(sql)) {
		const name = `read_${createHash("sha1").update(sql).digest("hex")}`
		reusedPlans.set(sql, { name, text: numberPlaceholders(sql) })
	}
	return sql
}

/**
 * Builds a read over a list of ids, bound one by one. Postgres never keeps a plan for an array of
 * unknown length, so only the one-id list, the hot case, reuses one.
 */
export function readByIds(ids: readonly unknown[], build: (list: string) => string): string {
	const sql = build(ids.map(() => "?").join(", "))
	return ids.length === 1 ? reusePlan(sql) : sql
}

const isStalePlan = (err: unknown) => (err as { code?: unknown } | null)?.code === "0A000"

class PreparedStatement {
	readonly sql: string
	private params: unknown[] = []
	private queryable: Queryable
	private planName: string | undefined

	constructor(queryable: Queryable, sql: string, inTransaction: boolean) {
		this.queryable = queryable
		const reused = reusedPlans.get(sql)
		this.sql = reused?.text ?? numberPlaceholders(sql)
		// A stale plan aborts a transaction, which leaves nothing to retry, so only pool reads reuse one.
		this.planName = inTransaction ? undefined : reused?.name
	}

	bind(...args: unknown[]): PreparedStatement {
		this.params = args
		return this
	}

	private async execute(): Promise<pg.QueryResult> {
		if (!this.planName) return this.queryable.query(this.sql, this.params)
		try {
			return await this.queryable.query({
				name: this.planName,
				text: this.sql,
				values: this.params,
			})
		} catch (err) {
			if (!isStalePlan(err)) throw err
			return this.queryable.query(this.sql, this.params)
		}
	}

	async first<T>(): Promise<T | null> {
		const result = await this.execute()
		return (result.rows[0] as T) ?? null
	}

	async all<T>(): Promise<{ results: T[] }> {
		const result = await this.execute()
		return { results: result.rows as T[] }
	}

	async run(): Promise<void> {
		await this.execute()
	}

	getSql(): string {
		return this.sql
	}

	getParams(): unknown[] {
		return this.params
	}
}

export class D1Compat {
	private pool: pg.Pool
	private client: pg.PoolClient | null

	constructor(pool: pg.Pool, client: pg.PoolClient | null = null) {
		this.pool = pool
		this.client = client
	}

	private get queryable(): Queryable {
		return this.client ?? this.pool
	}

	prepare(sql: string): PreparedStatement {
		return new PreparedStatement(this.queryable, sql, this.client !== null)
	}

	async batch(statements: PreparedStatement[]): Promise<void> {
		if (this.client) {
			for (const stmt of statements) {
				await this.client.query(stmt.getSql(), stmt.getParams())
			}
			return
		}
		const client = await this.pool.connect()
		try {
			await client.query("BEGIN")
			for (const stmt of statements) {
				await client.query(stmt.getSql(), stmt.getParams())
			}
			await client.query("COMMIT")
		} catch (err) {
			await client.query("ROLLBACK")
			throw err
		} finally {
			client.release()
		}
	}

	async transaction<T>(fn: (tx: D1Compat) => Promise<T>): Promise<T> {
		if (this.client) {
			return fn(this)
		}
		const client = await this.pool.connect()
		try {
			await client.query("BEGIN")
			const tx = new D1Compat(this.pool, client)
			const result = await fn(tx)
			await client.query("COMMIT")
			return result
		} catch (err) {
			await client.query("ROLLBACK")
			throw err
		} finally {
			client.release()
		}
	}
}

export function isUniqueViolation(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505"
}

export const LOCK_NAMESPACE = {
	recalc: 5301,
	voteBudget: 5302,
	voteIntegrity: 5303,
	freshUploads: 5304,
} as const

export async function advisoryXactLock(tx: D1Compat, key: string): Promise<void> {
	await tx.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").bind(key).run()
}

export async function advisoryXactLockIds(
	tx: D1Compat,
	namespace: number,
	id: number
): Promise<void> {
	await tx.prepare("SELECT pg_advisory_xact_lock(?::int, ?::int)").bind(namespace, id).run()
}

export async function tryAdvisoryXactLock(
	tx: D1Compat,
	namespace: number,
	id: number
): Promise<boolean> {
	const row = await tx
		.prepare("SELECT pg_try_advisory_xact_lock(?::int, ?::int) AS locked")
		.bind(namespace, id)
		.first<{ locked: boolean }>()
	return row?.locked === true
}
