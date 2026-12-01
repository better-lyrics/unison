import { config } from "@/config"

export type CohortDirection = "up" | "down"
export type CohortAction = "ban" | "hold"

export function machinePaced(medianGapSec: number | null): boolean {
	return medianGapSec !== null && medianGapSec < config.voteIntegrity.cohort.machineGapSec
}

export function coTargetingKeys(
	rows: { userId: number; target: number; votes: number }[],
	clusterSize: number,
	coTargetShare: number,
	minShare: number
): Set<number> {
	const hitters = new Map<number, Set<number>>()
	const perKey = new Map<number, number>()
	for (const r of rows) {
		const keys = hitters.get(r.target) ?? new Set<number>()
		keys.add(r.userId)
		hitters.set(r.target, keys)
		perKey.set(r.userId, (perKey.get(r.userId) ?? 0) + r.votes)
	}
	const shared = new Set(
		[...hitters].filter(([, keys]) => keys.size >= coTargetShare * clusterSize).map(([t]) => t)
	)
	const onShared = new Map<number, number>()
	for (const r of rows) {
		if (shared.has(r.target)) onShared.set(r.userId, (onShared.get(r.userId) ?? 0) + r.votes)
	}
	const passing = new Set<number>()
	for (const [userId, votes] of perKey) {
		if ((onShared.get(userId) ?? 0) >= minShare * votes) passing.add(userId)
	}
	return passing
}

export function creationClusters<T extends { createdAt: number }>(
	keys: T[],
	windowSec: number,
	minSize: number
): T[][] {
	const sorted = [...keys].sort((a, b) => a.createdAt - b.createdAt)
	const inCluster = new Array<boolean>(sorted.length).fill(false)
	let end = 0
	for (let start = 0; start < sorted.length; start++) {
		while (end < sorted.length && sorted[end].createdAt - sorted[start].createdAt <= windowSec)
			end++
		if (end - start >= minSize) inCluster.fill(true, start, end)
	}
	const clusters: T[][] = []
	let current: T[] = []
	for (const [i, key] of sorted.entries()) {
		if (!inCluster[i]) continue
		const last = current.at(-1)
		if (last && key.createdAt - last.createdAt > windowSec) {
			clusters.push(current)
			current = []
		}
		current.push(key)
	}
	if (current.length > 0) clusters.push(current)
	return clusters
}

export function median(values: number[]): number | null {
	if (values.length === 0) return null
	const sorted = [...values].sort((a, b) => a - b)
	const mid = Math.floor(sorted.length / 2)
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export interface EvidenceCurator {
	userId: number
	keys: number
	lyrics: number
}

export interface CohortEvidence {
	action: CohortAction | "clique"
	direction: CohortDirection | null
	windowStart: number
	windowEnd: number
	keyCount: number
	heldCount: number
	keyCreatedFrom: number | null
	keyCreatedTo: number | null
	votesPerKey: { median: number | null; max: number }
	medianGapSec: number | null
	directionShare: number | null
	curatorCount: number
	lyricCount: number
	curators: EvidenceCurator[]
	lyricIds: number[]
	pairs?: { count: number; minShared: number; minJaccard: number }
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`

function span(seconds: number): string {
	if (seconds < 120) return count(Math.round(seconds), "second")
	if (seconds < 7200) return count(Math.round(seconds / 60), "minute")
	if (seconds < 172800) return count(Math.round(seconds / 3600), "hour")
	return count(Math.round(seconds / 86400), "day")
}

export function cohortNote(e: CohortEvidence): string {
	const verb = e.direction === "down" ? "downvoted" : "upvoted"
	const reach = `${count(e.lyricCount, "lyric")} by ${count(e.curatorCount, "curator")}`
	const lines: string[] = []
	if (e.action === "clique") {
		lines.push(
			`${count(e.keyCount, "key")} voted the same way on the same lyrics: ${reach} over ${span(e.windowEnd - e.windowStart)}.`
		)
		if (e.pairs) {
			lines.push(
				`Every pair shares at least ${count(e.pairs.minShared, "lyric")} (overlap at least ${Math.round(e.pairs.minJaccard * 100)}%).`
			)
		}
		lines.push("The council decides.")
		return lines.join(" ")
	}
	const acted = { ban: "Banned", hold: "Held" }[e.action]
	if (e.keyCount > 0) {
		lines.push(`${acted} ${count(e.keyCount, "key")} that ${verb} ${reach} within an hour.`)
	} else {
		lines.push(`${count(e.heldCount, "key")} ${verb} ${reach} within an hour. The council decides.`)
	}
	if (e.keyCreatedFrom !== null && e.keyCreatedTo !== null) {
		lines.push(`The keys were created within ${span(e.keyCreatedTo - e.keyCreatedFrom)}.`)
	}
	lines.push(`Votes per key: median ${e.votesPerKey.median ?? 0}, most ${e.votesPerKey.max}.`)
	if (e.medianGapSec !== null) {
		lines.push(`Median time between a key's votes: ${span(e.medianGapSec)}.`)
	}
	if (e.directionShare !== null) {
		lines.push(
			`${Math.round(e.directionShare * 100)}% of their votes in the hour were ${verb.slice(0, -1)}s.`
		)
	}
	if (e.keyCount > 0 && e.heldCount > 0) {
		lines.push(
			`${count(e.heldCount, "more key")} ${e.heldCount === 1 ? "waits" : "wait"} for the council.`
		)
	}
	return lines.join(" ")
}

function maximalCliques(
	adjacency: Map<number, Set<number>>,
	minSize: number,
	maxSteps: number
): number[][] | null {
	const found: number[][] = []
	let steps = 0
	const expand = (r: number[], p: Set<number>, x: Set<number>) => {
		if (++steps > maxSteps) return
		if (p.size === 0 && x.size === 0) {
			if (r.length >= minSize) found.push(r)
			return
		}
		let pivot = -1
		let best = -1
		for (const u of [...p, ...x]) {
			const degree = [...p].filter((v) => adjacency.get(u)?.has(v)).length
			if (degree > best) {
				best = degree
				pivot = u
			}
		}
		for (const v of [...p].filter((v) => !adjacency.get(pivot)?.has(v))) {
			if (steps > maxSteps) return
			const neighbours = adjacency.get(v) ?? new Set<number>()
			expand(
				[...r, v],
				new Set([...p].filter((w) => neighbours.has(w))),
				new Set([...x].filter((w) => neighbours.has(w)))
			)
			p.delete(v)
			x.add(v)
		}
	}
	expand([], new Set(adjacency.keys()), new Set())
	return steps > maxSteps ? null : found
}

function linksWithin(adjacency: Map<number, Set<number>>, group: Set<number>, key: number) {
	let links = 0
	for (const other of adjacency.get(key) ?? []) if (group.has(other)) links++
	return links
}

function isDense(adjacency: Map<number, Set<number>>, group: Set<number>): boolean {
	const floor = config.voteIntegrity.clique.minDensity * (group.size - 1)
	return [...group].every((k) => linksWithin(adjacency, group, k) >= floor)
}

function denseCore(
	component: number[],
	adjacency: Map<number, Set<number>>,
	minSize: number
): Set<number> | null {
	const core = new Set(component)
	let pruned = true
	while (pruned && core.size >= minSize) {
		pruned = false
		const floor = Math.max(minSize - 1, config.voteIntegrity.clique.minDensity * (core.size - 1))
		for (const k of core) {
			if (linksWithin(adjacency, core, k) < floor) {
				core.delete(k)
				pruned = true
			}
		}
	}
	return core.size >= minSize ? core : null
}

function components(adjacency: Map<number, Set<number>>): number[][] {
	const seen = new Set<number>()
	const out: number[][] = []
	for (const start of adjacency.keys()) {
		if (seen.has(start)) continue
		const stack = [start]
		const component: number[] = []
		seen.add(start)
		while (stack.length > 0) {
			const node = stack.pop() as number
			component.push(node)
			for (const next of adjacency.get(node) ?? []) {
				if (!seen.has(next)) {
					seen.add(next)
					stack.push(next)
				}
			}
		}
		out.push(component)
	}
	return out
}

function mergeOverlapping(cliques: number[][], adjacency: Map<number, Set<number>>): Set<number>[] {
	const groups: Set<number>[] = []
	for (const clique of cliques) {
		const overlapping = groups.filter(
			(g) => 2 * clique.filter((k) => g.has(k)).length > Math.min(clique.length, g.size)
		)
		const merged = new Set(clique)
		for (const g of overlapping) for (const k of g) merged.add(k)
		if (!isDense(adjacency, merged)) {
			groups.push(new Set(clique))
			continue
		}
		for (const g of overlapping) groups.splice(groups.indexOf(g), 1)
		groups.push(merged)
	}
	return groups
}

export function cliqueGroups(
	pairs: [number, number][],
	minSize: number,
	maxExactKeys = config.voteIntegrity.clique.maxExactKeys,
	maxSteps = config.voteIntegrity.clique.maxSearchSteps
): number[][] {
	const adjacency = new Map<number, Set<number>>()
	const link = (a: number, b: number) => {
		const set = adjacency.get(a) ?? new Set<number>()
		set.add(b)
		adjacency.set(a, set)
	}
	for (const [a, b] of pairs) {
		link(a, b)
		link(b, a)
	}
	const groups: Set<number>[] = []
	for (const component of components(adjacency)) {
		if (component.length < minSize) continue
		const local = new Map(component.map((k) => [k, adjacency.get(k) ?? new Set<number>()]))
		const cliques =
			component.length > maxExactKeys ? null : maximalCliques(local, minSize, maxSteps)
		if (cliques) {
			groups.push(...mergeOverlapping(cliques, local))
			continue
		}
		const core = denseCore(component, adjacency, minSize)
		if (core) groups.push(core)
	}
	return groups
		.filter((g) => g.size >= minSize)
		.map((g) => [...g].sort((a, b) => a - b))
		.sort((a, b) => a[0] - b[0] || a.length - b.length)
}
