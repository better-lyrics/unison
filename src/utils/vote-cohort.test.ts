import {
	type UploadCohortKey,
	cliqueGroups,
	creationClusters,
	planUploadCohorts,
} from "@/utils/vote-cohort"
import { describe, expect, it } from "vitest"

const T0 = 1_796_000_000
const video = (n: number) => `Kq${n.toString(36).padStart(9, "0")}`

function uploader(
	userId: number,
	createdAt: number,
	videos: number[],
	ipHash: string | null = null
): UploadCohortKey {
	return {
		userId,
		keyId: `key-${userId}`,
		createdAt,
		exempt: false,
		uploads: videos.map((n) => ({ videoIds: [video(n)], title: null })),
		ipHash,
	}
}

const summary = (keys: UploadCohortKey[]) =>
	planUploadCohorts(keys).map((p) => ({ action: p.action, keys: p.keys.length }))

describe("planUploadCohorts", () => {
	it("bans keys created in one minute that flood the same songs", () => {
		const keys = Array.from({ length: 31 }, (_, i) =>
			uploader(
				i + 1,
				T0 + i * 2,
				Array.from({ length: 30 + (i % 17) }, (_, j) => (i * 3 + j) % 60)
			)
		)
		expect(summary(keys)).toEqual([{ action: "ban", keys: 31 }])
	})

	it("holds keys that each upload one lyric to a shared song, even from one address", () => {
		const keys = Array.from({ length: 10 }, (_, i) =>
			uploader(i + 1, T0 + i * 5, [i < 4 ? 1 : i < 7 ? 2 : 3])
		)
		expect(summary(keys)).toEqual([{ action: "hold", keys: 10 }])
		const sameAddress = keys.map((k) => ({ ...k, ipHash: "a1b2c3" }))
		expect(summary(sameAddress)).toEqual([{ action: "hold", keys: 10 }])
	})

	it("bans keys from one address that each upload two shared songs among unrelated ones", () => {
		const keys = Array.from({ length: 10 }, (_, i) =>
			uploader(i + 1, T0 + i * 5, [1, 2, 100 + i * 3, 101 + i * 3, 102 + i * 3], "a1b2c3")
		)
		expect(summary(keys)).toEqual([{ action: "ban", keys: 10 }])
		const apart = keys.map((k) => ({ ...k, ipHash: null }))
		expect(summary(apart)).toEqual([{ action: "hold", keys: 10 }])
	})

	it("holds a large burst of keys that each take a different song, even from one address", () => {
		const keys = Array.from({ length: 27 }, (_, i) => uploader(i + 1, T0 + i * 2, [100 + i]))
		expect(summary(keys)).toEqual([{ action: "hold", keys: 27 }])
		const sameAddress = keys.map((k) => ({ ...k, ipHash: "a1b2c3" }))
		expect(summary(sameAddress)).toEqual([{ action: "hold", keys: 27 }])
	})

	it("opens a case for a small cluster only when some of its keys share a song", () => {
		const apart = Array.from({ length: 6 }, (_, i) => uploader(i + 1, T0 + i * 60, [200 + i]))
		expect(planUploadCohorts(apart)).toEqual([])
		const sharing = apart.map((k, i) => (i < 3 ? uploader(k.userId, k.createdAt, [7]) : k))
		expect(planUploadCohorts(sharing).map((p) => [p.action, p.keys.map((k) => k.userId)])).toEqual([
			["hold", [1, 2, 3]],
		])
	})

	it("links uploads of the same song under different videos", () => {
		const keys = Array.from({ length: 10 }, (_, i) => ({
			...uploader(i + 1, T0 + i * 5, []),
			uploads: [
				{ videoIds: [video(300 + i)], title: "nova lights|paper harbour" },
				{ videoIds: [video(400 + i)], title: "nova lights|glass orchard" },
				{ videoIds: [video(500 + i)], title: "nova lights|tin lanterns" },
			],
		}))
		expect(summary(keys)).toEqual([{ action: "ban", keys: 10 }])
		const untitled = keys.map((k) => ({
			...k,
			uploads: k.uploads.map((u) => ({ ...u, title: null })),
		}))
		expect(planUploadCohorts(untitled)).toEqual([])
	})

	it("regression: a new user with one upload to a song the cohort also hit is never banned with it", () => {
		const keys = Array.from({ length: 10 }, (_, i) =>
			uploader(
				i + 1,
				T0 + i * 20,
				Array.from({ length: 40 }, (_, j) => (i * 7 + j) % 60)
			)
		)
		keys.push(uploader(999, T0 + 95, [3]))
		const plans = planUploadCohorts(keys)
		const banned = plans.filter((p) => p.action === "ban").flatMap((p) => p.keys)
		expect(banned.map((k) => k.userId)).not.toContain(999)
		const held = plans.filter((p) => p.action === "hold").flatMap((p) => p.keys)
		expect(held.map((k) => k.userId)).toContain(999)
	})

	it("regression: a new user with two uploads, one of them a song the cohort also hit, is never banned", () => {
		const keys = Array.from({ length: 10 }, (_, i) =>
			uploader(
				i + 1,
				T0 + i * 5,
				Array.from({ length: 6 }, (_, j) => (i + j) % 8)
			)
		)
		keys.push(uploader(999, T0 + 45, [3, 500]))
		const banned = planUploadCohorts(keys)
			.filter((p) => p.action === "ban")
			.flatMap((p) => p.keys.map((k) => k.userId))
		expect(banned).toHaveLength(10)
		expect(banned).not.toContain(999)
	})

	it("regression: a new user who only shares an address with the cohort is never banned", () => {
		const keys = Array.from({ length: 10 }, (_, i) =>
			uploader(
				i + 1,
				T0 + i * 5,
				Array.from({ length: 6 }, (_, j) => (i + j) % 8),
				"cgnat-exit"
			)
		)
		keys.push(uploader(999, T0 + 45, [700], "cgnat-exit"))
		const banned = planUploadCohorts(keys)
			.filter((p) => p.action === "ban")
			.flatMap((p) => p.keys.map((k) => k.userId))
		expect(banned).toHaveLength(10)
		expect(banned).not.toContain(999)
	})

	it("regression: a new user who uploads a song the cohort also hit twice is never banned", () => {
		const keys = Array.from({ length: 10 }, (_, i) =>
			uploader(
				i + 1,
				T0 + i * 5,
				Array.from({ length: 6 }, (_, j) => (i + j) % 8)
			)
		)
		keys.push(uploader(999, T0 + 45, [3, 3]))
		const banned = planUploadCohorts(keys)
			.filter((p) => p.action === "ban")
			.flatMap((p) => p.keys.map((k) => k.userId))
		expect(banned).toHaveLength(10)
		expect(banned).not.toContain(999)
	})

	it("regression: a new user behind the same address as two cohort keys is never banned", () => {
		const keys = Array.from({ length: 10 }, (_, i) =>
			uploader(
				i + 1,
				T0 + i * 5,
				Array.from({ length: 6 }, (_, j) => (i + j) % 8),
				i < 2 ? "cgnat-exit" : null
			)
		)
		keys.push(uploader(999, T0 + 45, [3, 500, 501, 502, 503], "cgnat-exit"))
		const banned = planUploadCohorts(keys)
			.filter((p) => p.action === "ban")
			.flatMap((p) => p.keys.map((k) => k.userId))
		expect(banned).toHaveLength(10)
		expect(banned).not.toContain(999)
	})

	it("regression: newcomers who all sync the same two new singles get a case, not a ban", () => {
		const keys = Array.from({ length: 8 }, (_, i) => uploader(i + 1, T0 + i * 7, [1, 2]))
		expect(summary(keys)).toEqual([{ action: "hold", keys: 8 }])
	})

	it("regression: a new user whose two uploads are both songs the cohort flooded is never banned", () => {
		const keys = Array.from({ length: 10 }, (_, i) =>
			uploader(
				i + 1,
				T0 + i * 5,
				Array.from({ length: 6 }, (_, j) => (i + j) % 8)
			)
		)
		keys.push(uploader(999, T0 + 45, [3, 4]))
		const banned = planUploadCohorts(keys)
			.filter((p) => p.action === "ban")
			.flatMap((p) => p.keys.map((k) => k.userId))
		expect(banned).toHaveLength(10)
		expect(banned).not.toContain(999)
	})

	it("never bans exempt keys and holds the rest of their cluster", () => {
		const keys = Array.from({ length: 10 }, (_, i) => ({
			...uploader(i + 1, T0 + i * 5, [7, 8]),
			exempt: i < 3,
		}))
		expect(summary(keys)).toEqual([{ action: "hold", keys: 10 }])
	})

	it("leaves an ordinary day of new uploaders alone", () => {
		const keys = [
			uploader(1, T0, [1]),
			uploader(2, T0 + 900, [2, 3]),
			uploader(3, T0 + 1500, [1]),
			uploader(4, T0 + 3000, [4]),
			uploader(5, T0 + 7200, [1]),
			uploader(6, T0 + 7300, [5]),
		]
		expect(planUploadCohorts(keys)).toEqual([])
	})
})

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
