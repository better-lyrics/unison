import { COMMUNITY_KEY_ID, config } from "@/config"
import { STRIKE_EVENT_KINDS_SQL } from "@/db/council-events"
import { COUNTED_VOTER_PREDICATE, exemptFromAutoAction, songIdentity } from "@/db/predicates"
import type { Env } from "@/types"
import {
	COHORT_STRIKE_KINDS_SQL,
	type CohortStrikeKind,
	holdInFamilySql,
} from "@/utils/strike-kinds"
import type {
	CohortDirection,
	EvidenceCurator,
	UploadCohortKey,
	UploadedLyric,
} from "@/utils/vote-cohort"

export interface CohortKey {
	userId: number
	keyId: string
	direction: CohortDirection
	createdAt: number
	exempt: boolean
	votes: number
	directionVotes: number
	medianGapSec: number | null
	lastVoteAt: number
}

export async function findCohortKeys(env: Env, now: number): Promise<CohortKey[]> {
	const { windowSec, minTargetVotes, minDirectionShare, freshKeySec, readTimeoutMs } =
		config.voteIntegrity.cohort
	return env.DB.transaction(async (tx) => {
		await tx.prepare(`SET LOCAL statement_timeout = ${Math.floor(readTimeoutMs)}`).run()
		const res = await tx
			.prepare(`
				WITH paced AS (
					SELECT user_id, vote, created_at,
						created_at - LAG(created_at) OVER (PARTITION BY user_id ORDER BY created_at) AS gap
					FROM votes
					WHERE created_at >= ?::int AND created_at <= ?::int AND is_self_vote = 0
				),
				per_key AS (
					SELECT user_id, COUNT(*) AS votes, COUNT(*) FILTER (WHERE vote = 1) AS up,
						MIN(created_at) AS first_vote, MAX(created_at) AS last_vote,
						percentile_cont(0.5) WITHIN GROUP (ORDER BY gap) AS median_gap
					FROM paced GROUP BY user_id
					HAVING GREATEST(COUNT(*) FILTER (WHERE vote = 1), COUNT(*) FILTER (WHERE vote = -1)) >= ?::int
						AND GREATEST(COUNT(*) FILTER (WHERE vote = 1), COUNT(*) FILTER (WHERE vote = -1))
							>= ?::float8 * COUNT(*)
				)
				SELECT k.user_id, u.key_id, u.created_at, k.votes, k.up, k.last_vote, k.median_gap,
					${exemptFromAutoAction("u")} AS exempt
				FROM per_key k
				JOIN users u ON u.id = k.user_id
				WHERE u.banned_at IS NULL AND u.votes_discounted_at IS NULL
					AND u.created_at >= k.first_vote - ?::int
					AND NOT EXISTS (SELECT 1 FROM vote_strike_holds h
						WHERE h.user_id = k.user_id AND (h.acted OR h.released)
							AND ${holdInFamilySql("h", "vote")})
				ORDER BY k.user_id
			`)
			.bind(now - windowSec, now, minTargetVotes, minDirectionShare, freshKeySec)
			.all<{
				user_id: number
				key_id: string
				created_at: number
				votes: number | string
				up: number | string
				last_vote: number
				median_gap: number | string | null
				exempt: boolean
			}>()
		return res.results.map((r) => {
			const votes = Number(r.votes)
			const up = Number(r.up)
			const direction: CohortDirection = up * 2 >= votes ? "up" : "down"
			return {
				userId: r.user_id,
				keyId: r.key_id,
				direction,
				createdAt: r.created_at,
				exempt: r.exempt,
				votes,
				directionVotes: direction === "up" ? up : votes - up,
				medianGapSec: r.median_gap === null ? null : Number(r.median_gap),
				lastVoteAt: r.last_vote,
			}
		})
	})
}

export type UploadCohortCandidate = UploadCohortKey & { lyricsIds: number[] }

export async function findUploadCohortKeys(
	env: Env,
	now: number
): Promise<UploadCohortCandidate[]> {
	const { windowSec, freshKeySec, readTimeoutMs } = config.voteIntegrity.cohort
	return env.DB.transaction(async (tx) => {
		await tx.prepare(`SET LOCAL statement_timeout = ${Math.floor(readTimeoutMs)}`).run()
		const res = await tx
			.prepare(`
				WITH recent AS (
					SELECT l.id, l.submitter_id, l.created_at,
						ARRAY(SELECT l.video_id UNION
							SELECT lv.video_id FROM lyrics_video_ids lv WHERE lv.lyrics_id = l.id) AS video_ids,
						${songIdentity("l")} AS title
					FROM lyrics l
					WHERE l.created_at >= ?::int AND l.created_at <= ?::int AND l.submitter_id IS NOT NULL
				),
				per_key AS (
					SELECT submitter_id AS user_id, MIN(created_at) AS first_upload,
						array_agg(id ORDER BY id) AS lyrics_ids,
						json_agg(json_build_object('videoIds', video_ids, 'title', title) ORDER BY id) AS uploads
					FROM recent
					GROUP BY submitter_id
				)
				SELECT k.user_id, u.key_id, u.created_at, k.lyrics_ids, k.uploads, o.ip_hash,
					${exemptFromAutoAction("u")} AS exempt
				FROM per_key k
				JOIN users u ON u.id = k.user_id
				LEFT JOIN key_origins o ON o.key_id = u.key_id
				WHERE u.banned_at IS NULL AND u.created_at >= k.first_upload - ?::int
					AND NOT EXISTS (SELECT 1 FROM vote_strike_holds h
						WHERE h.user_id = k.user_id AND (h.acted OR h.released)
							AND ${holdInFamilySql("h", "upload")})
				ORDER BY k.user_id
			`)
			.bind(now - windowSec, now, freshKeySec)
			.all<{
				user_id: number
				key_id: string
				created_at: number
				lyrics_ids: number[]
				uploads: UploadedLyric[]
				ip_hash: string | null
				exempt: boolean
			}>()
		return res.results.map((r) => ({
			userId: r.user_id,
			keyId: r.key_id,
			createdAt: r.created_at,
			exempt: r.exempt,
			uploads: r.uploads,
			lyricsIds: r.lyrics_ids,
			ipHash: r.ip_hash,
		}))
	})
}

export interface KeyTargetVotes {
	userId: number
	target: number
	votes: number
}

export async function keyTargetVotes(
	env: Env,
	keyIds: number[],
	opts: { since: number; until: number; vote: 1 | -1; freshSubmitterSince: number }
): Promise<KeyTargetVotes[]> {
	const res = await env.DB.prepare(
		`SELECT v.user_id, CASE WHEN s.created_at >= ?::int THEN 0 ELSE l.submitter_id END AS target,
			COUNT(*) AS votes
		FROM votes v
		JOIN lyrics l ON l.id = v.lyrics_id
		JOIN users s ON s.id = l.submitter_id
		WHERE v.user_id = ANY(?::int[]) AND v.created_at >= ?::int AND v.created_at <= ?::int
			AND v.vote = ?::int AND v.is_self_vote = 0
		GROUP BY 1, 2`
	)
		.bind(opts.freshSubmitterSince, keyIds, opts.since, opts.until, opts.vote)
		.all<{ user_id: number; target: number; votes: number | string }>()
	return res.results.map((r) => ({
		userId: r.user_id,
		target: r.target,
		votes: Number(r.votes),
	}))
}

export async function openHolds(
	env: Env,
	userIds: number[],
	scope: { kind: "cohort"; targetId: number } | { kind: "upload_cohort" }
): Promise<Map<number, number>> {
	const targetId = scope.kind === "cohort" ? scope.targetId : null
	const res = await env.DB.prepare(
		`SELECT DISTINCT ON (h.user_id) h.user_id, h.strike_id FROM vote_strike_holds h
		JOIN vote_strikes s ON s.id = h.strike_id
		WHERE h.user_id = ANY(?::int[]) AND s.kind = ? AND (?::int IS NULL OR s.submitter_id = ?::int)
			AND NOT h.acted
		ORDER BY h.user_id, s.undone_at IS NULL DESC, h.strike_id DESC`
	)
		.bind(userIds, scope.kind, targetId, targetId)
		.all<{ user_id: number; strike_id: number }>()
	return new Map(res.results.map((r) => [r.user_id, r.strike_id]))
}

export interface CohortTargets {
	curatorCount: number
	lyricCount: number
	curators: EvidenceCurator[]
	lyricIds: number[]
}

export async function cohortTargets(
	env: Env,
	keyIds: number[],
	opts: { since: number; until: number; vote: 1 | -1 | null; minKeysPerLyric?: number }
): Promise<CohortTargets> {
	const { evidenceCurators, evidenceLyrics } = config.voteIntegrity.cohort
	const res = await env.DB.prepare(`
		WITH hits AS (
			SELECT v.lyrics_id, l.submitter_id AS sid, v.user_id
			FROM votes v JOIN lyrics l ON l.id = v.lyrics_id
			WHERE v.user_id = ANY(?::int[]) AND v.created_at >= ?::int AND v.created_at <= ?::int
				AND v.is_self_vote = 0 AND l.submitter_id IS NOT NULL
				AND (?::int IS NULL OR v.vote = ?::int)
		),
		lyric_hits AS (
			SELECT lyrics_id, sid, COUNT(DISTINCT user_id) AS keys FROM hits
			GROUP BY lyrics_id, sid HAVING COUNT(DISTINCT user_id) >= ?::int
		),
		curator_hits AS (
			SELECT h.sid, COUNT(DISTINCT h.user_id) AS keys, COUNT(DISTINCT h.lyrics_id) AS lyrics
			FROM hits h JOIN lyric_hits lh ON lh.lyrics_id = h.lyrics_id
			GROUP BY h.sid
		)
		SELECT
			(SELECT COUNT(*) FROM curator_hits) AS curator_count,
			(SELECT COUNT(*) FROM lyric_hits) AS lyric_count,
			COALESCE((SELECT json_agg(json_build_object('userId', sid, 'keys', keys, 'lyrics', lyrics))
				FROM (SELECT * FROM curator_hits ORDER BY keys DESC, lyrics DESC, sid LIMIT ?::int) c),
				'[]'::json) AS curators,
			COALESCE((SELECT array_agg(lyrics_id) FROM (
				SELECT lyrics_id FROM lyric_hits ORDER BY keys DESC, lyrics_id LIMIT ?::int) t),
				'{}') AS lyric_ids
	`)
		.bind(
			keyIds,
			opts.since,
			opts.until,
			opts.vote,
			opts.vote,
			opts.minKeysPerLyric ?? 1,
			evidenceCurators,
			evidenceLyrics
		)
		.first<{
			curator_count: number | string
			lyric_count: number | string
			curators: { userId: number; keys: number | string; lyrics: number | string }[]
			lyric_ids: number[]
		}>()
	return {
		curatorCount: Number(res?.curator_count ?? 0),
		lyricCount: Number(res?.lyric_count ?? 0),
		curators: (res?.curators ?? []).map((c) => ({
			userId: c.userId,
			keys: Number(c.keys),
			lyrics: Number(c.lyrics),
		})),
		lyricIds: res?.lyric_ids ?? [],
	}
}

export async function freshKeyVotes(env: Env, now: number): Promise<number> {
	const { windowSec, freshKeySec } = config.voteIntegrity.cohort
	const row = await env.DB.prepare(
		`SELECT COUNT(*) AS n FROM votes v JOIN users u ON u.id = v.user_id
		WHERE v.created_at >= ?::int AND v.created_at <= ?::int AND u.created_at >= v.created_at - ?::int
			AND ${COUNTED_VOTER_PREDICATE}`
	)
		.bind(now - windowSec, now, freshKeySec)
		.first<{ n: number | string }>()
	return Number(row?.n ?? 0)
}

export interface CliquePair {
	a: number
	b: number
	shared: number
	jaccard: number
}

export async function findCliquePairs(env: Env, now: number): Promise<CliquePair[]> {
	const { windowSec, fanOutCap, minShared, minJaccard } = config.voteIntegrity.clique
	return env.DB.transaction(async (tx) => {
		await tx
			.prepare(
				`SET LOCAL statement_timeout = ${Math.floor(config.voteIntegrity.clique.readTimeoutMs)}`
			)
			.run()
		const res = await tx
			.prepare(`
		WITH eligible AS (
			SELECT v.user_id, v.lyrics_id, v.vote
			FROM votes v
			JOIN users u ON u.id = v.user_id
			JOIN lyrics l ON l.id = v.lyrics_id
			WHERE v.created_at >= ?::int AND v.is_self_vote = 0 AND l.deleted_at IS NULL
				AND u.banned_at IS NULL AND u.votes_discounted_at IS NULL AND u.key_id <> ?
				AND u.id NOT IN (SELECT user_id FROM committee_members)
		),
		narrow AS (
			SELECT lyrics_id FROM eligible GROUP BY lyrics_id HAVING COUNT(*) <= ?::int
		),
		targets AS (
			SELECT e.* FROM eligible e JOIN narrow n ON n.lyrics_id = e.lyrics_id
		),
		sizes AS (
			SELECT user_id, COUNT(*) AS n FROM eligible
			WHERE user_id IN (SELECT user_id FROM targets GROUP BY user_id HAVING COUNT(*) >= ?::int)
			GROUP BY user_id
		),
		pairs AS (
			SELECT a.user_id AS a, b.user_id AS b, COUNT(*) AS shared
			FROM targets a
			JOIN targets b ON b.lyrics_id = a.lyrics_id AND b.vote = a.vote AND b.user_id > a.user_id
			WHERE a.user_id IN (SELECT user_id FROM sizes) AND b.user_id IN (SELECT user_id FROM sizes)
			GROUP BY a.user_id, b.user_id
			HAVING COUNT(*) >= ?::int
		)
		SELECT p.a, p.b, p.shared, p.shared::float8 / (sa.n + sb.n - p.shared) AS jaccard
		FROM pairs p
		JOIN sizes sa ON sa.user_id = p.a
		JOIN sizes sb ON sb.user_id = p.b
		WHERE p.shared::float8 / (sa.n + sb.n - p.shared) >= ?::float8
		ORDER BY p.a, p.b
	`)
			.bind(now - windowSec, COMMUNITY_KEY_ID, fanOutCap, minShared, minShared, minJaccard)
			.all<{ a: number; b: number; shared: number | string; jaccard: number }>()
		return res.results.map((r) => ({
			a: r.a,
			b: r.b,
			shared: Number(r.shared),
			jaccard: Number(r.jaccard),
		}))
	})
}

export async function cliqueCaseKeys(env: Env): Promise<Set<number>> {
	const res = await env.DB.prepare(
		`SELECT DISTINCT h.user_id FROM vote_strike_holds h
		JOIN vote_strikes s ON s.id = h.strike_id
		WHERE s.kind = 'clique'`
	).all<{ user_id: number }>()
	return new Set(res.results.map((r) => r.user_id))
}

export interface CohortAlert {
	id: number
	kind: CohortStrikeKind
	submitterKeyId: string
	detectedAt: number
	keyCount: number
	undone: boolean
	note: string
	evidence: unknown
}

export async function listCohortAlerts(env: Env, since: number): Promise<CohortAlert[]> {
	const res = await env.DB.prepare(
		`SELECT s.id, s.kind, u.key_id, s.detected_at, s.key_count, s.undone_at IS NOT NULL AS undone,
			s.evidence, e.note
		FROM vote_strikes s
		JOIN users u ON u.id = s.submitter_id
		LEFT JOIN LATERAL (
			SELECT note FROM council_events ce
			WHERE ce.ref_id = s.id AND ce.kind IN (${STRIKE_EVENT_KINDS_SQL})
			ORDER BY ce.id LIMIT 1
		) e ON TRUE
		WHERE s.kind IN (${COHORT_STRIKE_KINDS_SQL}) AND s.detected_at >= ?::int
		ORDER BY s.detected_at DESC, s.id DESC
		LIMIT 100`
	)
		.bind(since)
		.all<{
			id: number
			kind: CohortStrikeKind
			key_id: string
			detected_at: number
			key_count: number
			undone: boolean
			evidence: unknown
			note: string | null
		}>()
	return res.results.map((r) => ({
		id: r.id,
		kind: r.kind,
		submitterKeyId: r.key_id,
		detectedAt: r.detected_at,
		keyCount: r.key_count,
		undone: r.undone,
		note: r.note ?? "",
		evidence: r.evidence,
	}))
}
