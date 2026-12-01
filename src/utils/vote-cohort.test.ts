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

	it("regression: keys loosely tied to a clique never join its group", () => {
		const pairs: [number, number][] = []
		for (let a = 1; a <= 6; a++) for (let b = a + 1; b <= 6; b++) pairs.push([a, b])
		pairs.push([1, 20], [1, 21], [20, 21])
		expect(cliqueGroups(pairs, 3)).toEqual([[1, 2, 3, 4, 5, 6]])
	})

	it("regression: a ring of neighbours that overlap a little never chains into one group", () => {
		for (const size of [30, 250]) {
			const ring: [number, number][] = []
			for (let i = 0; i < size; i++) ring.push([i, (i + 1) % size], [i, (i + 2) % size])
			const groups = cliqueGroups(ring, 3)
			expect(Math.max(0, ...groups.map((g) => g.length))).toBeLessThanOrEqual(5)
			expect(new Set(groups.flat()).size).toBe(groups.flat().length)
		}
	})

	it("regression: a tight clique is found inside a large loose component", () => {
		const pairs: [number, number][] = []
		for (let a = 0; a < 10; a++) for (let b = a + 1; b < 10; b++) pairs.push([a, b])
		for (let i = 9; i < 300; i++) pairs.push([i, i + 1])
		expect(cliqueGroups(pairs, 3)).toEqual([Array.from({ length: 10 }, (_, i) => i)])
	})

	it("keeps a large dense farm as one group", () => {
		const farm: [number, number][] = []
		for (let a = 0; a < 250; a++) for (let b = a + 1; b < 250; b++) farm.push([a, b])
		expect(cliqueGroups(farm, 3)).toEqual([Array.from({ length: 250 }, (_, i) => i)])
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
