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

	it("regression: a clique touching a group by one key stays its own group", () => {
		const pairs: [number, number][] = []
		for (let a = 1; a <= 6; a++) for (let b = a + 1; b <= 6; b++) pairs.push([a, b])
		pairs.push([1, 20], [1, 21], [20, 21])
		expect(cliqueGroups(pairs, 3)).toEqual([
			[1, 20, 21],
			[1, 2, 3, 4, 5, 6],
		])
	})

	it("regression: a ring of neighbours that overlap a little never chains into one group", () => {
		const ring: [number, number][] = []
		for (let i = 0; i < 30; i++) ring.push([i, (i + 1) % 30], [i, (i + 2) % 30])
		expect(Math.max(...cliqueGroups(ring, 3).map((g) => g.length))).toBeLessThanOrEqual(5)
	})

	it("regression: a large sparse component is not one group, a large dense one is", () => {
		const ring: [number, number][] = []
		for (let i = 0; i < 250; i++) ring.push([i, (i + 1) % 250], [i, (i + 2) % 250])
		expect(cliqueGroups(ring, 3, 200)).toEqual([])
		const farm: [number, number][] = []
		for (let a = 0; a < 250; a++) for (let b = a + 1; b < 250; b++) farm.push([a, b])
		expect(cliqueGroups(farm, 3, 200)).toEqual([Array.from({ length: 250 }, (_, i) => i)])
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
