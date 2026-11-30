import { COMMUNITY_KEY_ID, config } from "@/config"
import { exemptFromAutoAction } from "@/db/standing"
import type { Env } from "@/types"
import type { CohortDirection, EvidenceCurator } from "@/utils/vote-cohort"

export interface CohortMember {
	userId: number
	keyId: string
	direction: CohortDirection
	keyCreatedAt: number
	exempt: boolean
	cohort: string
	inCluster: boolean
	votes: number
	directionVotes: number
	medianGapSec: number | null
	topSubmitterId: number
	lastVoteAt: number
}

export async function findCohortMembers(env: Env, now: number): Promise<CohortMember[]> {
	const {
		windowSec,
		minKeys,
		minTargetVotes,
		minDirectionShare,
		creationClusterSec,
		freshKeySec,
		freshSubmitterSec,
		submitterWindowSec,
	} = config.voteIntegrity.cohort
	const res = await env.DB.prepare(`
		WITH raw AS (
			SELECT v.user_id, v.lyrics_id, v.vote, v.created_at, l.submitter_id AS sid
			FROM votes v
			JOIN lyrics l ON l.id = v.lyrics_id
			JOIN users u ON u.id = v.user_id
			JOIN users s ON s.id = l.submitter_id
			WHERE v.created_at >= ?::int AND v.created_at <= ?::int AND v.is_self_vote = 0
				AND l.deleted_at IS NULL AND s.key_id <> ?
				AND u.banned_at IS NULL AND u.votes_discounted_at IS NULL
				AND NOT EXISTS (SELECT 1 FROM vote_strike_holds h WHERE h.user_id = v.user_id)
		),
		keys AS (
			SELECT r.user_id, u.created_at AS key_created, COUNT(*) AS votes,
				COUNT(*) FILTER (WHERE r.vote = 1) AS up
			FROM raw r JOIN users u ON u.id = r.user_id
			GROUP BY r.user_id, u.created_at
			HAVING u.created_at >= MIN(r.created_at) - ?::int
		),
		fresh_submitters AS (
			SELECT id, 'w' || (created_at / ?::int) AS bucket FROM users
			WHERE id IN (SELECT sid FROM raw) AND created_at >= ?::int
			UNION ALL
			SELECT id, 'x' || ((created_at + ?::int / 2) / ?::int) FROM users
			WHERE id IN (SELECT sid FROM raw) AND created_at >= ?::int
		),
		grouped AS (
			SELECT 'c' || r.sid AS gkey, r.vote, r.user_id, r.sid FROM raw r
			UNION ALL
			SELECT f.bucket, r.vote, r.user_id, r.sid
			FROM raw r JOIN fresh_submitters f ON f.id = r.sid
			WHERE r.vote = 1
		),
		key_targets AS (
			SELECT g.gkey, g.vote, g.user_id, k.key_created, COUNT(*) AS target_votes
			FROM grouped g JOIN keys k ON k.user_id = g.user_id
			WHERE (CASE WHEN g.vote = 1 THEN k.up ELSE k.votes - k.up END) >= ?::float8 * k.votes
			GROUP BY g.gkey, g.vote, g.user_id, k.key_created
			HAVING COUNT(*) >= ?::int
		),
		cohorts AS (
			SELECT kt.gkey, kt.vote FROM key_targets kt
			JOIN grouped g ON g.gkey = kt.gkey AND g.vote = kt.vote AND g.user_id = kt.user_id
			GROUP BY kt.gkey, kt.vote
			HAVING COUNT(DISTINCT kt.user_id) >= ?::int
				AND (kt.gkey LIKE 'c%' OR COUNT(DISTINCT g.sid) >= 2)
		),
		cluster_scan AS (
			SELECT kt.gkey, kt.vote, kt.user_id, kt.target_votes, kt.key_created,
				COUNT(*) OVER (
					PARTITION BY kt.gkey, kt.vote ORDER BY kt.key_created
					RANGE BETWEEN CURRENT ROW AND ?::int FOLLOWING
				) AS window_keys
			FROM key_targets kt JOIN cohorts c ON c.gkey = kt.gkey AND c.vote = kt.vote
		),
		cluster_keys AS (
			SELECT gkey, vote, user_id, target_votes,
				MAX(window_keys) OVER (
					PARTITION BY gkey, vote ORDER BY key_created
					RANGE BETWEEN ?::int PRECEDING AND CURRENT ROW
				) >= ?::int AS in_cluster
			FROM cluster_scan
		),
		clustered AS (
			SELECT gkey, vote FROM cluster_keys GROUP BY gkey, vote HAVING bool_or(in_cluster)
		),
		target_curator AS (
			SELECT DISTINCT ON (g.gkey, g.vote) g.gkey, g.vote, g.sid
			FROM grouped g JOIN clustered c ON c.gkey = g.gkey AND c.vote = g.vote
			JOIN key_targets kt ON kt.gkey = g.gkey AND kt.vote = g.vote AND kt.user_id = g.user_id
			GROUP BY g.gkey, g.vote, g.sid
			ORDER BY g.gkey, g.vote, COUNT(*) DESC, g.sid
		),
		members AS (
			SELECT DISTINCT ON (ck.user_id, ck.vote) ck.user_id, ck.vote, ck.gkey, ck.in_cluster, tc.sid
			FROM cluster_keys ck
			JOIN clustered c ON c.gkey = ck.gkey AND c.vote = ck.vote
			JOIN target_curator tc ON tc.gkey = ck.gkey AND tc.vote = ck.vote
			ORDER BY ck.user_id, ck.vote, ck.in_cluster DESC, ck.target_votes DESC, ck.gkey
		),
		member_votes AS (
			SELECT raw.* FROM raw WHERE user_id IN (SELECT user_id FROM members)
		),
		pace AS (
			SELECT user_id, percentile_cont(0.5) WITHIN GROUP (ORDER BY gap) AS median_gap
			FROM (
				SELECT user_id,
					created_at - LAG(created_at) OVER (PARTITION BY user_id ORDER BY created_at) AS gap
				FROM member_votes
			) g
			WHERE gap IS NOT NULL
			GROUP BY user_id
		),
		tallies AS (
			SELECT user_id, COUNT(*) AS votes, COUNT(*) FILTER (WHERE vote = 1) AS up,
				MAX(created_at) AS last_vote
			FROM member_votes GROUP BY user_id
		)
		SELECT m.user_id, m.vote, u.key_id, u.created_at, ${exemptFromAutoAction("u")} AS exempt,
			m.gkey, m.in_cluster, t.votes, t.up, t.last_vote, p.median_gap, m.sid
		FROM members m
		JOIN users u ON u.id = m.user_id
		JOIN tallies t ON t.user_id = m.user_id
		LEFT JOIN pace p ON p.user_id = m.user_id
		ORDER BY m.user_id, m.vote
	`)
		.bind(
			now - windowSec,
			now,
			COMMUNITY_KEY_ID,
			freshKeySec,
			submitterWindowSec,
			now - freshSubmitterSec,
			submitterWindowSec,
			submitterWindowSec,
			now - freshSubmitterSec,
			minDirectionShare,
			minTargetVotes,
			minKeys,
			creationClusterSec,
			creationClusterSec,
			minKeys
		)
		.all<{
			user_id: number
			vote: number
			key_id: string
			created_at: number
			exempt: boolean
			gkey: string
			in_cluster: boolean
			votes: number | string
			up: number | string
			last_vote: number
			median_gap: number | string | null
			sid: number
		}>()
	return res.results.map((r) => {
		const votes = Number(r.votes)
		const up = Number(r.up)
		return {
			userId: r.user_id,
			keyId: r.key_id,
			direction: r.vote === 1 ? "up" : "down",
			keyCreatedAt: r.created_at,
			exempt: r.exempt,
			cohort: `${r.gkey}:${r.vote}`,
			inCluster: r.in_cluster,
			votes,
			directionVotes: r.vote === 1 ? up : votes - up,
			medianGapSec: r.median_gap === null ? null : Number(r.median_gap),
			topSubmitterId: r.sid,
			lastVoteAt: r.last_vote,
		}
	})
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
		WHERE v.created_at >= ?::int AND v.created_at <= ?::int AND u.created_at >= v.created_at - ?::int`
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
	const res = await env.DB.prepare(`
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
}

export async function cliqueCaseKeys(env: Env): Promise<Set<number>> {
	const res = await env.DB.prepare(
		`SELECT DISTINCT h.user_id FROM vote_strike_holds h
		JOIN vote_strikes s ON s.id = h.strike_id
		WHERE NOT h.acted AND s.kind = 'clique'`
	).all<{ user_id: number }>()
	return new Set(res.results.map((r) => r.user_id))
}

export interface CohortAlert {
	id: number
	kind: "cohort" | "clique"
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
			WHERE ce.ref_id = s.id AND ce.kind IN ('vote_strike', 'vote_cohort', 'vote_clique')
			ORDER BY ce.id LIMIT 1
		) e ON TRUE
		WHERE s.kind IN ('cohort', 'clique') AND s.detected_at >= ?::int
		ORDER BY s.detected_at DESC, s.id DESC
		LIMIT 100`
	)
		.bind(since)
		.all<{
			id: number
			kind: "cohort" | "clique"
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
