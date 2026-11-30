import { cliqueGroups } from "@/utils/vote-cohort"
import { describe, expect, it } from "vitest"

describe("cliqueGroups", () => {
	it("needs every pair inside a group to qualify, so a chain is never a clique", () => {
		expect(
			cliqueGroups(
				[
					[1, 2],
					[2, 3],
				],
				3
			)
		).toEqual([])
	})

	it("keeps the keys of overlapping cliques together and leaves out keys tied to only one member", () => {
		const pairs: [number, number][] = [
			[1, 2],
			[1, 3],
			[2, 3],
			[3, 4],
			[2, 4],
			[1, 9],
		]
		expect(cliqueGroups(pairs, 3)).toEqual([[1, 2, 3, 4]])
	})
})
