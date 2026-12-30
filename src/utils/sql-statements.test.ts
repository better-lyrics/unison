import { describe, expect, it } from "vitest"
import { splitStatements } from "./sql-statements"

describe("splitStatements", () => {
	it("splits only on semicolons that end a statement", () => {
		const statements = [
			"CREATE TABLE a (note TEXT DEFAULT 'one; it''s two')",
			"DO $$ BEGIN PERFORM 1; PERFORM '$'; END $$",
			"DO $body$ BEGIN PERFORM $$;$$; END $body$",
			'COMMENT ON COLUMN a."odd;name" IS NULL',
		]
		const sql = `-- first; still a comment, isn't it\n${statements.join(";\n/* skip; this */\n")};\n-- the end;\n`
		expect(splitStatements(sql)).toEqual(statements)
	})

	it("regression: a comment still separates the words around it", () => {
		expect(splitStatements("SELECT/* note */1;")).toEqual(["SELECT 1"])
	})
})
