import { config } from "@/config"
import { type CouncilPerson, loadPersonDecor, toCouncilPerson } from "@/db/council-person"
import {
	type FlagReason,
	type OpenFlag,
	type VoteCaseVotes,
	listOpenFlags,
	listRecentFlags,
} from "@/db/flags"
import type { CaseStatus } from "@/db/report-cases"
import { resolvePeople } from "@/db/users"
import type { Env } from "@/types"

interface CouncilVoteCaseVotes extends Omit<VoteCaseVotes, "downvoters"> {
	downvoters: {
		voter: CouncilPerson | null
		keyAgeDays: number
		standing: boolean
		votedAt: number
	}[]
}

export interface CouncilFlagItem
	extends Omit<OpenFlag, "submitterId" | "reports" | "removerIds" | "keeperIds" | "votes"> {
	submitter: CouncilPerson | null
	reports: {
		id: number
		reason: FlagReason
		details: string | null
		reporter: CouncilPerson | null
		createdAt: number
	}[]
	removers: CouncilPerson[]
	keepers: CouncilPerson[]
	votes?: CouncilVoteCaseVotes
}

export async function listCouncilFlags(
	env: Env,
	viewerId: number
): Promise<{ items: CouncilFlagItem[]; needed: number }> {
	const flags = await listOpenFlags(env, viewerId)
	const people = await resolvePeople(env, [
		...new Set(
			flags.flatMap((f) => [
				...(f.submitterId === null ? [] : [f.submitterId]),
				...f.reports.map((r) => r.reporterId),
				...f.removerIds,
				...f.keeperIds,
				...(f.votes?.downvoters.map((d) => d.voterId) ?? []),
			])
		),
	])
	const decor = await loadPersonDecor(env, [...people.values()])
	const person = (id: number | null) => {
		const found = id === null ? undefined : people.get(id)
		return found ? toCouncilPerson(found, decor) : null
	}
	const items = flags.map(({ submitterId, reports, removerIds, keeperIds, votes, ...flag }) => ({
		...flag,
		...(votes
			? {
					votes: {
						...votes,
						downvoters: votes.downvoters.map(({ voterId, ...downvoter }) => ({
							...downvoter,
							voter: person(voterId),
						})),
					},
				}
			: {}),
		submitter: person(submitterId),
		reports: reports.map(({ reporterId, ...report }) => ({
			...report,
			reporter: person(reporterId),
		})),
		removers: removerIds.flatMap((id) => person(id) ?? []),
		keepers: keeperIds.flatMap((id) => person(id) ?? []),
	}))
	return { items, needed: config.council.reportFlags.removals }
}

interface BotFlagCase {
	id: number
	lyricsId: number
	videoId: string
	song: string
	artist: string
	submitterName: string | null
	openedAt: number
	status: CaseStatus
	decidedAt: number | null
	reports: { reason: FlagReason; details: string | null; createdAt: number }[]
	removals: number
	keeps: number
}

export async function listBotFlags(
	env: Env,
	sinceSec: number
): Promise<{ needed: number; cases: BotFlagCase[] }> {
	const flags = await listRecentFlags(env, sinceSec)
	const submitters = await resolvePeople(env, [
		...new Set(flags.flatMap((f) => (f.submitterId === null ? [] : [f.submitterId]))),
	])
	const cases = flags.map((f) => ({
		id: f.id,
		lyricsId: f.lyricsId,
		videoId: f.videoId,
		song: f.song,
		artist: f.artist,
		submitterName:
			f.submitterId === null ? null : (submitters.get(f.submitterId)?.displayName ?? null),
		openedAt: f.openedAt,
		status: f.status,
		decidedAt: f.decidedAt,
		reports: f.reports.map(({ reason, details, createdAt }) => ({ reason, details, createdAt })),
		removals: f.removerIds.length,
		keeps: f.keeperIds.length,
	}))
	return { needed: config.council.reportFlags.removals, cases }
}
