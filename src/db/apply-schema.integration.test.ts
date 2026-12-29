import { applySchema } from "@/db/apply-schema"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
} from "@/test/integration-harness"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"

describeIntegration("applySchema (integration)", () => {
	let db: IntegrationDb

	const dropProbes = () =>
		db.pool.query("DROP TABLE IF EXISTS schema_state, migration_probe_a, migration_probe_b")

	beforeAll(async () => {
		db = await openIntegrationDb()
	})

	beforeEach(async () => {
		await dropProbes()
		await db.pool.query("CREATE TABLE migration_probe_a (n INTEGER)")
		await db.pool.query("CREATE TABLE migration_probe_b (n INTEGER)")
	})

	afterAll(async () => {
		await dropProbes()
		await db.pool.end()
	})

	it("runs a schema once, even when replicas start together, and again after it changes", async () => {
		const schema = "INSERT INTO migration_probe_a VALUES (1);"
		const count = async () =>
			(await db.pool.query("SELECT count(*)::int AS n FROM migration_probe_a")).rows[0].n

		const applied = await Promise.all([applySchema(db.pool, schema), applySchema(db.pool, schema)])
		expect(applied.sort()).toEqual([false, true])
		expect(await count()).toBe(1)

		await applySchema(db.pool, `${schema}\nINSERT INTO migration_probe_a VALUES (2);`)
		expect(await count()).toBe(3)
	})

	it("runs a schema again when the last run failed half way", async () => {
		const broken =
			"INSERT INTO migration_probe_a VALUES (1); INSERT INTO migration_probe_c VALUES (1);"
		await expect(applySchema(db.pool, broken)).rejects.toThrow("migration_probe_c")
		await expect(applySchema(db.pool, broken)).rejects.toThrow("migration_probe_c")
	})

	it("regression: a live read that locks the same tables in the other order never fails", async () => {
		const reader = await db.pool.connect()
		try {
			await reader.query("BEGIN")
			await reader.query("SELECT * FROM migration_probe_b")
			const migration = applySchema(
				db.pool,
				`ALTER TABLE migration_probe_a ADD COLUMN IF NOT EXISTS extra INTEGER;
				 ALTER TABLE migration_probe_b ADD COLUMN IF NOT EXISTS extra INTEGER;`
			)
			await new Promise((resolve) => setTimeout(resolve, 300))
			await reader.query("SELECT * FROM migration_probe_a")
			await new Promise((resolve) => setTimeout(resolve, 1500))
			await reader.query("COMMIT")
			expect(await migration).toBe(true)
		} finally {
			reader.release()
		}
	})
})
