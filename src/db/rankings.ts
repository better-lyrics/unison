import { config } from "@/config"
import { getPrimary } from "@/db/lyrics"
import { rankingCacheKey, rankingVersionKey } from "@/db/serve-cache"
import { Logger } from "@/infra/logger"
import type { Confidence, Env, LyricsRow } from "@/types"
import { entryRank, isSyncKind, priors, scoreParts, unisonRank } from "@/utils/provider-ranking"
import { type SyncKind, syncTypeFor } from "@/utils/sync-type"

const cacheLog = new Logger("cache")

export interface RankingEntry {
	fingerprint: string
	providers: string[]
	syncType: SyncKind
	lineCount: number
	rank: number
	voteScore: number
	effectiveScore: number
	voteCount: number
	/** Kish effective sample size of the counted votes, (Σw)² / Σw²; the vote term's n. */
	effectiveVotes: number
	/** The scored counts behind effectiveScore. */
	upvotes: number
	downvotes: number
	confidence: Confidence
	proven: boolean
	hidden: boolean
	userVote?: 1 | -1 | null
}

export interface RankingUnison {
	id: number
	syncType: SyncKind
	rank: number
	voteScore: number
	effectiveScore: number
	voteCount: number
	effectiveVotes: number
	upvotes: number
	downvotes: number
	confidence: Confidence
	proven: boolean
	sealed: boolean
}

export interface RankingPayload {
	schema: 1
	videoId: string
	version: number
	priorsVersion: number
	priors: Record<string, number>
	w: number
	voting: boolean
	entries: RankingEntry[]
	unison: RankingUnison | null
}

interface EntryRow {
	id: number
	fingerprint: string
	providers: string[]
	sync_type: string
	line_count: number
	effective_score: number
	vote_count: number
	effective_votes: number
	upvotes: number
	downvotes: number
	confidence: Confidence
	standing_up: number
	hidden: boolean
}

const ENTRY_COLUMNS = `e.id, e.fingerprint, e.providers, e.sync_type, e.line_count, e.effective_score,
	e.vote_count, e.effective_votes, e.upvotes, e.downvotes, e.confidence, e.standing_up,
	(e.vote_hidden_since IS NOT NULL OR e.report_hidden_at IS NOT NULL) AS hidden`

function toEntry(row: EntryRow): RankingEntry {
	const scored = {
		effectiveScore: Number(row.effective_score),
		voteCount: Number(row.vote_count),
		effectiveVotes: Number(row.effective_votes),
		upvotes: Number(row.upvotes),
		downvotes: Number(row.downvotes),
		standingUp: Number(row.standing_up),
		confidence: row.confidence,
	}
	return {
		fingerprint: row.fingerprint,
		providers: row.providers,
		syncType: isSyncKind(row.sync_type) ? row.sync_type : "unsynced",
		lineCount: Number(row.line_count),
		rank: entryRank(row.providers, scored),
		...scoreParts(scored),
		hidden: row.hidden === true,
	}
}

export function unisonOf(primary: LyricsRow | null): RankingUnison | null {
	if (!primary) return null
	const syncType = syncTypeFor(primary.sync_type, primary.format)
	const sealed = primary.committee_approved_at != null
	const scored = {
		effectiveScore: Number(primary.effective_score),
		voteCount: Number(primary.vote_count),
		// Lyrics not rescored or backfilled since the column was added fall back to their raw count.
		effectiveVotes: Number(primary.effective_votes ?? primary.vote_count),
		upvotes: Number(primary.upvotes ?? 0),
		downvotes: Number(primary.downvotes ?? 0),
		standingUp: Number(primary.standing_up ?? 0),
		confidence: primary.confidence,
	}
	return {
		id: primary.id,
		syncType,
		rank: unisonRank(syncType, sealed, scored),
		...scoreParts(scored, sealed),
		sealed,
	}
}

/**
 * Everyone's ranking for a video. Only entries a vote counts on, or that are hidden, are listed; the
 * rest rank at their prior, which the client already has. Hidden entries come first so the cap never
 * drops one.
 */
export async function buildSharedRanking(
	env: Env,
	videoId: string,
	version: number,
	primary: LyricsRow | null
): Promise<RankingPayload> {
	const voting = config.providerRanking.providerVoting
	const rows = voting
		? await env.DB.prepare(
				`SELECT ${ENTRY_COLUMNS} FROM provider_entries e
				WHERE e.video_id = ?
					AND (e.vote_count > 0 OR e.vote_hidden_since IS NOT NULL OR e.report_hidden_at IS NOT NULL)
				ORDER BY (e.vote_hidden_since IS NOT NULL OR e.report_hidden_at IS NOT NULL) DESC,
					e.vote_count DESC, e.id
				LIMIT ?`
			)
				.bind(videoId, config.providerRanking.maxEntries)
				.all<EntryRow>()
		: { results: [] as EntryRow[] }
	return {
		schema: 1,
		videoId,
		version,
		priorsVersion: config.providerRanking.priorsVersion,
		priors: priors(),
		w: config.providerRanking.w,
		voting,
		entries: rows.results.map(toEntry),
		unison: unisonOf(primary),
	}
}

function rankingTtl(env: Env): number {
	const ttl = Number.parseInt(env.CACHE_TTL_SECONDS) || config.cache.ttlSeconds
	return Math.min(ttl, config.providerRanking.cacheTtlSeconds)
}

/**
 * Stores a shared ranking unless a newer version is already cached. An equal version replaces the
 * copy, so one cached before a config change is rebuilt once instead of on every request.
 */
export function cacheSharedRanking(env: Env, ranking: RankingPayload): Promise<boolean> {
	return env.CACHE.putIfNewer(rankingCacheKey(ranking.videoId), ranking, rankingTtl(env))
}

function isCurrent(cached: RankingPayload): boolean {
	const { priorsVersion, w, providerVoting } = config.providerRanking
	return (
		cached.schema === 1 &&
		cached.priorsVersion === priorsVersion &&
		cached.w === w &&
		cached.voting === providerVoting
	)
}

export async function getSharedRanking(env: Env, videoId: string): Promise<RankingPayload> {
	const raw = await env.CACHE.get(rankingCacheKey(videoId))
	if (raw) {
		try {
			const cached = JSON.parse(raw) as RankingPayload
			if (isCurrent(cached)) return cached
		} catch {
			cacheLog.warn("corrupt ranking entry", { key: rankingCacheKey(videoId) })
		}
	}
	const version = Number(await env.CACHE.get(rankingVersionKey(videoId))) || 0
	const ranking = await buildSharedRanking(env, videoId, version, await getPrimary(env, videoId))
	await cacheSharedRanking(env, ranking)
	return ranking
}

/** The shared ranking with the caller's own votes, including entries only the caller has rated so far. */
export async function personalRanking(
	env: Env,
	shared: RankingPayload,
	userId: number | null
): Promise<RankingPayload> {
	if (userId === null || !shared.voting) return shared
	const voted = await env.DB.prepare(
		`SELECT ${ENTRY_COLUMNS}, v.vote, v.provider AS claimed FROM provider_votes v
		JOIN provider_entries e ON e.id = v.entry_id
		WHERE v.user_id = ? AND e.video_id = ?
		ORDER BY e.id
		LIMIT ?`
	)
		.bind(userId, shared.videoId, config.providerRanking.maxEntries)
		.all<EntryRow & { vote: number; claimed: string }>()
	// An entry is a fingerprint under one sync type (see findEntryId in provider-entries).
	const keyOf = (fingerprint: string, syncType: string) => `${fingerprint}|${syncType}`
	const votes = new Map(
		voted.results.map((r) => [keyOf(r.fingerprint, r.sync_type), Number(r.vote) as 1 | -1])
	)
	const listed = new Set(shared.entries.map((e) => keyOf(e.fingerprint, e.syncType)))
	return {
		...shared,
		entries: [
			...shared.entries.map((e) => ({
				...e,
				userVote: votes.get(keyOf(e.fingerprint, e.syncType)) ?? null,
			})),
			// An entry only the caller has rated may list no provider yet (their vote is held): show it
			// under the provider the caller saw, for the caller alone.
			...voted.results
				.filter((r) => !listed.has(keyOf(r.fingerprint, r.sync_type)))
				.map((r) => ({
					...toEntry(r.providers.length > 0 ? r : { ...r, providers: [r.claimed] }),
					userVote: Number(r.vote) as 1 | -1,
				})),
		],
	}
}

export async function getRanking(
	env: Env,
	videoId: string,
	userId: number | null
): Promise<RankingPayload> {
	return personalRanking(env, await getSharedRanking(env, videoId), userId)
}
