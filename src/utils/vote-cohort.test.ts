import { cliqueGroups, creationClusters } from "@/utils/vote-cohort"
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

describe("creationClusters", () => {
	const keys = (times: number[]) => times.map((createdAt, id) => ({ id, createdAt }))

	it("keeps only keys inside a window that holds enough keys, whatever order they arrive in", () => {
		const burst = Array.from({ length: 5 }, (_, i) => 10_000 + i * 60)
		const clusters = creationClusters(keys([50_000, ...burst.reverse(), 1_000]), 3600, 5)
		expect(clusters.map((c) => c.map((k) => k.createdAt))).toEqual([
			[...burst].sort((a, b) => a - b),
		])
	})

	it("splits keys created more than a window apart into separate clusters", () => {
		const clusters = creationClusters(keys([0, 10, 20, 10_000, 10_010, 10_020]), 3600, 3)
		expect(clusters.map((c) => c.length)).toEqual([3, 3])
	})
})
