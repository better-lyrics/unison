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

export interface UploadedLyric {
	videoIds: string[]
	title: string | null
}

export interface UploadCohortKey {
	userId: number
	keyId: string
	createdAt: number
	exempt: boolean
	uploads: UploadedLyric[]
	ipHash: string | null
}

export interface UploadCohortPlan<K extends UploadCohortKey = UploadCohortKey> {
	action: CohortAction
	keys: K[]
}

const songTags = (u: UploadedLyric) => [
	...u.videoIds.map((v) => `v:${v}`),
	...(u.title ? [`t:${u.title}`] : []),
]

function cohortSongs(keys: UploadCohortKey[]) {
	const parent = new Map<string, string>()
	const find = (tag: string): string => {
		let root = tag
		while (parent.get(root) !== root) root = parent.get(root) as string
		parent.set(tag, root)
		return root
	}
	for (const key of keys) {
		for (const upload of key.uploads) {
			const [first, ...others] = songTags(upload)
			if (!parent.has(first)) parent.set(first, first)
			for (const tag of others) {
				if (!parent.has(tag)) parent.set(tag, tag)
				parent.set(find(tag), find(first))
			}
		}
	}
	const songOf = (u: UploadedLyric) => find(songTags(u)[0])
	const keysBySong = new Map<string, Set<number>>()
	const keysByIp = new Map<string, Set<number>>()
	const add = (groups: Map<string, Set<number>>, tag: string, userId: number) => {
		const group = groups.get(tag) ?? new Set<number>()
		group.add(userId)
		groups.set(tag, group)
	}
	for (const key of keys) {
		for (const upload of key.uploads) add(keysBySong, songOf(upload), key.userId)
		if (key.ipHash) add(keysByIp, key.ipHash, key.userId)
	}
	const { minSharedKeys } = config.voteIntegrity.uploadCohort
	const songsOfKey = (key: UploadCohortKey) => new Set(key.uploads.map(songOf))
	const sharedSongs = (key: UploadCohortKey) =>
		[...songsOfKey(key)].filter((song) => (keysBySong.get(song)?.size ?? 0) >= minSharedKeys).length
	const othersOnIp = (key: UploadCohortKey) =>
		key.ipHash === null ? 0 : (keysByIp.get(key.ipHash)?.size ?? 1) - 1
	return { keysBySong, keysByIp, songsOfKey, sharedSongs, othersOnIp }
}

function banEligible(cluster: UploadCohortKey[]): Set<number> {
	const { banMinSharedSongs, banMinSharedSongsWithIp, banSongShare, minSharedKeys } =
		config.voteIntegrity.uploadCohort
	const songs = cohortSongs(cluster)
	const eligible = new Set<number>()
	for (const key of cluster) {
		const shared = songs.sharedSongs(key)
		const flooding =
			shared >= banMinSharedSongs && shared >= banSongShare * songs.songsOfKey(key).size
		const sameAddress = shared >= banMinSharedSongsWithIp && songs.othersOnIp(key) >= minSharedKeys
		if (flooding || sameAddress) eligible.add(key.userId)
	}
	return eligible
}

function linkedKeys<K extends UploadCohortKey>(cluster: K[]): K[] {
	const { minSharedKeys } = config.voteIntegrity.uploadCohort
	const songs = cohortSongs(cluster)
	return cluster.filter((k) => songs.sharedSongs(k) > 0 || songs.othersOnIp(k) >= minSharedKeys - 1)
}

export function uploadSpread(keys: UploadCohortKey[]): {
	songs: number
	sameSongKeys: number
	sameIpKeys: number
} {
	const { keysBySong, keysByIp } = cohortSongs(keys)
	const largest = (groups: Map<string, Set<number>>) =>
		Math.max(0, ...[...groups.values()].map((g) => g.size))
	return {
		songs: keysBySong.size,
		sameSongKeys: largest(keysBySong),
		sameIpKeys: largest(keysByIp),
	}
}

export function planUploadCohorts<K extends UploadCohortKey>(keys: K[]): UploadCohortPlan<K>[] {
	const { clusterSec, minKeys, banClusterSec, banMinKeys, unlinkedHoldMinKeys } =
		config.voteIntegrity.uploadCohort
	const plans: UploadCohortPlan<K>[] = []
	const banned = new Set<number>()
	const eligible = keys.filter((k) => !k.exempt)
	for (const cluster of creationClusters(eligible, banClusterSec, banMinKeys)) {
		const passing = banEligible(cluster)
		for (const ban of creationClusters(
			cluster.filter((k) => passing.has(k.userId)),
			banClusterSec,
			banMinKeys
		)) {
			plans.push({ action: "ban", keys: ban })
			for (const k of ban) banned.add(k.userId)
		}
	}
	const rest = keys.filter((k) => !banned.has(k.userId))
	const burst = new Set(
		creationClusters(rest, banClusterSec, unlinkedHoldMinKeys)
			.flat()
			.map((k) => k.userId)
	)
	for (const cluster of creationClusters(rest, clusterSec, minKeys)) {
		const linked = new Set(linkedKeys(cluster).map((k) => k.userId))
		const hold = cluster.filter((k) => burst.has(k.userId) || linked.has(k.userId))
		if (hold.length > 0) plans.push({ action: "hold", keys: hold })
	}
	return plans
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
	topAsn?: { asn: number; keys: number; share: number }
	noEdgeKeys?: number
	uploads?: { songs: number; sameSongKeys: number; sameIpKeys: number }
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
	const activity = e.uploads
		? `uploaded ${count(e.lyricCount, "lyric")} to ${count(e.uploads.songs, "song")}`
		: `${verb} ${reach}`
	if (e.keyCount > 0) {
		lines.push(`${acted} ${count(e.keyCount, "key")} that ${activity} within an hour.`)
	} else {
		lines.push(`${count(e.heldCount, "key")} ${activity} within an hour. The council decides.`)
	}
	if (e.keyCreatedFrom !== null && e.keyCreatedTo !== null) {
		lines.push(`The keys were created within ${span(e.keyCreatedTo - e.keyCreatedFrom)}.`)
	}
	if (e.uploads) {
		if (e.uploads.sameSongKeys > 1) {
			lines.push(`Up to ${e.uploads.sameSongKeys} of the keys uploaded to the same song.`)
		}
		if (e.uploads.sameIpKeys > 1) {
			lines.push(
				`${e.uploads.sameIpKeys} of the ${e.keyCount + e.heldCount} keys registered from the same IP address.`
			)
		}
	} else {
		lines.push(`Votes per key: median ${e.votesPerKey.median ?? 0}, most ${e.votesPerKey.max}.`)
		if (e.medianGapSec !== null) {
			lines.push(`Median time between a key's votes: ${span(e.medianGapSec)}.`)
		}
		if (e.directionShare !== null) {
			lines.push(
				`${Math.round(e.directionShare * 100)}% of their votes in the hour were ${verb.slice(0, -1)}s.`
			)
		}
	}
	if (e.topAsn) {
		lines.push(
			`${e.topAsn.keys} of the ${e.keyCount + e.heldCount} keys registered from network AS${e.topAsn.asn}.`
		)
	}
	if (e.noEdgeKeys) {
		lines.push(`${count(e.noEdgeKeys, "key")} registered without going through Cloudflare.`)
	}
	if (e.keyCount > 0 && e.heldCount > 0) {
		lines.push(
			`${count(e.heldCount, "more key")} ${e.heldCount === 1 ? "waits" : "wait"} for the council.`
		)
	}
	return lines.join(" ")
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

class MinHeap {
	private items: { degree: number; key: number }[] = []

	push(degree: number, key: number): void {
		const items = this.items
		items.push({ degree, key })
		let i = items.length - 1
		while (i > 0) {
			const parent = (i - 1) >> 1
			if (items[parent].degree <= items[i].degree) break
			;[items[parent], items[i]] = [items[i], items[parent]]
			i = parent
		}
	}

	pop(): { degree: number; key: number } | undefined {
		const items = this.items
		const top = items[0]
		const last = items.pop()
		if (items.length > 0 && last) {
			items[0] = last
			let i = 0
			for (;;) {
				const left = 2 * i + 1
				const right = left + 1
				let least = i
				if (left < items.length && items[left].degree < items[least].degree) least = left
				if (right < items.length && items[right].degree < items[least].degree) least = right
				if (least === i) break
				;[items[least], items[i]] = [items[i], items[least]]
				i = least
			}
		}
		return top
	}
}

function densestGroup(
	keys: Set<number>,
	adjacency: Map<number, Set<number>>,
	minSize: number
): Set<number> | null {
	const group = new Set(keys)
	const degree = new Map<number, number>()
	for (const k of group) {
		let links = 0
		for (const other of adjacency.get(k) ?? []) if (group.has(other)) links++
		degree.set(k, links)
	}
	const heap = new MinHeap()
	for (const [k, d] of degree) heap.push(d, k)
	while (group.size >= minSize) {
		const floor = Math.max(minSize - 1, config.voteIntegrity.clique.minDensity * (group.size - 1))
		let weakest = heap.pop()
		while (weakest && (!group.has(weakest.key) || degree.get(weakest.key) !== weakest.degree)) {
			weakest = heap.pop()
		}
		if (!weakest) return null
		if (weakest.degree >= floor) return group
		group.delete(weakest.key)
		for (const other of adjacency.get(weakest.key) ?? []) {
			if (!group.has(other)) continue
			const d = (degree.get(other) ?? 0) - 1
			degree.set(other, d)
			heap.push(d, other)
		}
	}
	return null
}

export function cliqueGroups(
	pairs: [number, number][],
	minSize: number,
	maxGroups = config.voteIntegrity.clique.maxCasesPerRun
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
	const groups: number[][] = []
	for (const component of components(adjacency)) {
		const left = new Set(component)
		while (left.size >= minSize && groups.length < maxGroups) {
			const group = densestGroup(left, adjacency, minSize)
			if (!group) break
			groups.push([...group].sort((a, b) => a - b))
			for (const k of group) left.delete(k)
		}
	}
	return groups.sort((a, b) => a[0] - b[0])
}
