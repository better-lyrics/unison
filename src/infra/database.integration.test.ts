import { randomUUID } from "node:crypto"
import { describeIntegration } from "@/test/integration-harness"
import pg from "pg"
import { afterAll, beforeAll, expect, it } from "vitest"
import { D1Compat, reusePlan } from "./database"

const VIEW = `plan_probe_${randomUUID().slice(0, 8)}`
const READ = reusePlan(`SELECT p.* FROM ${VIEW} p WHERE p.id = ?`)

describeIntegration("reused query plans (integration)", () => {
	let pool: pg.Pool
	let db: D1Compat
	const defineView = (columns: string) =>
		pool.query(`CREATE OR REPLACE VIEW ${VIEW} AS SELECT 1 AS id, ${columns}`)

	beforeAll(async () => {
		const url = process.env.INTEGRATION_DATABASE_URL ?? process.env.DATABASE_URL
		if (!url) throw new Error("INTEGRATION_DATABASE_URL or DATABASE_URL is required")
		pool = new pg.Pool({ connectionString: url, max: 1 })
		db = new D1Compat(pool)
		await defineView("'Paper Lanterns' AS title")
	})

	afterAll(async () => {
		try {
			await pool.query(`DROP VIEW IF EXISTS ${VIEW}`)
		} finally {
			await pool.end()
		}
	})

	it("keeps one plan on the connection for a repeated read", async () => {
		for (const id of [1, 2, 1]) await db.prepare(READ).bind(id).first()
		const { rows } = await pool.query(
			"SELECT generic_plans + custom_plans AS runs FROM pg_prepared_statements WHERE statement LIKE $1",
			[`%${VIEW}%`]
		)
		expect(rows.map((r) => Number(r.runs))).toEqual([3])
	})

	it("answers when a deploy adds a column under a reused plan", async () => {
		await db.prepare(READ).bind(1).first()
		await defineView("'Paper Lanterns' AS title, 'Glass Tide' AS album")
		expect(await db.prepare(READ).bind(1).first()).toEqual({
			id: 1,
			title: "Paper Lanterns",
			album: "Glass Tide",
		})
	})

	it("answers inside a transaction after a column was added", async () => {
		await db.prepare(READ).bind(1).first()
		await defineView("'Paper Lanterns' AS title, 'Glass Tide' AS album, 'en' AS language")
		const row = await db.transaction((tx) => tx.prepare(READ).bind(1).first())
		expect(row).toMatchObject({ language: "en" })
	})
})
