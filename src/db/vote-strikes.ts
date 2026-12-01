import { COMMUNITY_KEY_ID, config } from "@/config"
import {
	awardStrikePenaltyXp,
	revokeConfidenceXp,
	revokeStrikePenaltyXp,
} from "@/db/contribution-events"
import { recordCouncilEvent } from "@/db/council-events"
import {
	CLAIMABLE_HOLD,
	COUNTED_VOTER_PREDICATE,
	LOYAL_ONLY_EXPR_JOINED,
	NOW_EPOCH,
	RIVAL_DOWNVOTE_EXPR,
} from "@/db/predicates"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"
import {
	CASE_EVENT_OF,
	COHORT_STRIKE_KINDS_SQL,
	type CohortStrikeKind,
	holdInFamilySql,
	sameFamilySql,
} from "@/utils/strike-kinds"
import { type CohortEvidence, cohortNote } from "@/utils/vote-cohort"

const log = new Logger("db")

const CLEARED_UNTIL = `SELECT user_id, MAX(COALESCE(released_at, acted_at)) AS until
	FROM vote_strike_holds WHERE (acted OR released) AND ${holdInFamilySql("vote_strike_holds", "vote")}
	GROUP BY user_id`

export interface SuspectKey {
	userId: number
	submitterId: number
	votes: number
	ring: boolean
	serial: boolean
	lastVoteAt: number
}

export async function findSuspectKeys(
	env: Env,
	opts: { now?: number; all?: boolean } = {}
): Promise<SuspectKey[]> {
	const { freshSec, devotedShare, ring, serialMinVotes, serialWindowSec, lookbackSec } =
		config.voteIntegrity
	const now = opts.now ?? Math.floor(Date.now() / 1000)
	const baselineStart = now - ring.baselineSec
	const loadSince = opts.all ? 0 : Math.min(baselineStart, now - lookbackSec - ring.windowSec)
	const candidateSince = opts.all ? 0 : now - lookbackSec
	const res = await env.DB.prepare(`
		WITH active AS (
			SELECT DISTINCT user_id FROM votes WHERE vote = 1 AND created_at >= ?::int
		),
		all_votes AS (
			SELECT v.user_id, l.submitter_id AS sid, v.created_at,
				v.created_at <= COALESCE(cl.until, -1) AS cleared
			FROM active a
			JOIN votes v ON v.user_id = a.user_id
			JOIN lyrics l ON l.id = v.lyrics_id
			JOIN users u ON u.id = v.user_id
			JOIN users s ON s.id = l.submitter_id
			LEFT JOIN (${CLEARED_UNTIL}) cl ON cl.user_id = v.user_id
			WHERE v.is_self_vote = 0 AND v.vote = 1 AND u.banned_at IS NULL AND s.key_id <> ?
		),
		counted AS (
			SELECT user_id, sid, created_at FROM all_votes WHERE NOT cleared
		),
		per_key AS (
			SELECT user_id, COUNT(*) FILTER (WHERE NOT cleared) AS total, MIN(created_at) AS first_vote,
				MAX(created_at) FILTER (WHERE NOT cleared) >= ?::int AS candidate
			FROM all_votes GROUP BY user_id
			HAVING COUNT(*) FILTER (WHERE NOT cleared) > 0
		),
		devoted AS (
			SELECT c.user_id, c.sid, COUNT(*) AS n, MIN(c.created_at) AS first_on_sid,
				MAX(c.created_at) AS last_vote, k.first_vote, k.candidate,
				(k.first_vote - u.created_at) < ? AS fresh,
				bool_and(${COUNTED_VOTER_PREDICATE}) AS counted_voter
			FROM counted c
			JOIN per_key k ON k.user_id = c.user_id
			JOIN users u ON u.id = c.user_id
			GROUP BY c.user_id, c.sid, k.total, k.first_vote, k.candidate, u.created_at
			HAVING COUNT(*) >= ?::float8 * k.total
		),
		baseline AS (
			SELECT sid, COUNT(*) AS fresh_keys
			FROM devoted
			WHERE fresh AND counted_voter AND first_on_sid >= ?::int AND first_on_sid < ?::int
			GROUP BY sid
		),
		rings AS (
			SELECT a.user_id, a.sid
			FROM devoted a
			JOIN devoted b ON b.sid = a.sid AND b.fresh AND ABS(b.first_vote - a.first_vote) <= ?
			LEFT JOIN baseline bl ON bl.sid = a.sid
			WHERE a.fresh AND a.candidate
			GROUP BY a.user_id, a.sid, bl.fresh_keys
			HAVING COUNT(*) >= GREATEST(?::int,
				CEIL(?::float8 * COALESCE(bl.fresh_keys, 0) * ?::int / ?::int))
		),
		bursts AS (
			SELECT user_id, sid, MAX(in_window) AS peak
			FROM (
				SELECT c.user_id, c.sid, COUNT(*) OVER (
					PARTITION BY c.user_id, c.sid ORDER BY c.created_at
					RANGE BETWEEN CURRENT ROW AND ?::int FOLLOWING
				) AS in_window
				FROM counted c
				JOIN devoted d ON d.user_id = c.user_id AND d.sid = c.sid
				WHERE d.fresh AND d.candidate
			) w
			GROUP BY user_id, sid
		)
		SELECT d.user_id, d.sid, d.n, d.last_vote, (r.user_id IS NOT NULL) AS ring,
			COALESCE(b.peak >= ?, FALSE) AS serial
		FROM devoted d
		JOIN users u ON u.id = d.user_id
		LEFT JOIN rings r ON r.user_id = d.user_id AND r.sid = d.sid
		LEFT JOIN bursts b ON b.user_id = d.user_id AND b.sid = d.sid
		WHERE d.candidate AND u.votes_discounted_at IS NULL AND u.vote_strike_id IS NULL
			AND (r.user_id IS NOT NULL OR b.peak >= ?)
	`)
		.bind(
			loadSince,
			COMMUNITY_KEY_ID,
			candidateSince,
			freshSec,
			devotedShare,
			baselineStart,
			now,
			ring.windowSec,
			ring.minKeys,
			ring.trafficFactor,
			ring.windowSec,
			ring.baselineSec,
			serialWindowSec,
			serialMinVotes,
			serialMinVotes
		)
		.all<{
			user_id: number
			sid: number
			n: number | string
			last_vote: number
			ring: boolean
			serial: boolean
		}>()
	return (res.results || []).map((r) => ({
		userId: r.user_id,
		submitterId: r.sid,
		votes: Number(r.n),
		ring: r.ring,
		serial: r.serial,
		lastVoteAt: r.last_vote,
	}))
}

export interface RivalVoter {
	userId: number
	votes: number
	lastVoteAt: number
}

export async function findRivalVoters(
	env: Env,
	opts: { now?: number; all?: boolean } = {}
): Promise<RivalVoter[]> {
	const { lookbackSec, rival } = config.voteIntegrity
	const now = opts.now ?? Math.floor(Date.now() / 1000)
	const since = opts.all ? 0 : now - lookbackSec
	const res = await env.DB.prepare(`
		WITH candidates AS (
			SELECT user_id FROM votes WHERE vote = -1 AND created_at >= ?::int
			UNION
			SELECT submitter_id FROM lyrics WHERE submitter_id IS NOT NULL AND created_at >= ?::int
		),
		marks AS (
			SELECT submitter_id, MAX(evidence_until) AS at FROM vote_strikes
			WHERE kind = 'rival' GROUP BY submitter_id
		),
		cast_votes AS (
			SELECT v.user_id, v.created_at, v.vote = -1 AND ${RIVAL_DOWNVOTE_EXPR} AS rival
			FROM candidates c
			JOIN votes v ON v.user_id = c.user_id AND v.is_self_vote = 0
			JOIN users u ON u.id = v.user_id
			LEFT JOIN marks m ON m.submitter_id = v.user_id
			LEFT JOIN (${CLEARED_UNTIL}) cl ON cl.user_id = v.user_id
			WHERE u.banned_at IS NULL AND u.key_id <> ? AND v.created_at > COALESCE(m.at, -1)
				AND v.created_at > COALESCE(cl.until, -1)
		),
		tallies AS (
			SELECT user_id, COUNT(*) AS cast_count,
				COUNT(*) FILTER (WHERE rival) AS rival_votes,
				MAX(created_at) FILTER (WHERE rival) AS last_vote
			FROM cast_votes GROUP BY user_id
		)
		SELECT user_id, rival_votes, last_vote FROM tallies
		WHERE rival_votes >= ?::int AND rival_votes >= ?::float8 * cast_count
		ORDER BY user_id
	`)
		.bind(since, since, COMMUNITY_KEY_ID, rival.minVotes, rival.share)
		.all<{ user_id: number; rival_votes: number | string; last_vote: number }>()
	return res.results.map((r) => ({
		userId: r.user_id,
		votes: Number(r.rival_votes),
		lastVoteAt: r.last_vote,
	}))
}

export async function recordRivalStrikes(
	env: Env,
	voters: RivalVoter[],
	now = Math.floor(Date.now() / 1000)
): Promise<RecordedStrike[]> {
	const recorded: RecordedStrike[] = []
	for (const voter of voters) {
		try {
			const strike = await env.DB.transaction(async (tx) => {
				await tx.prepare("SELECT id FROM users WHERE id = ? FOR UPDATE").bind(voter.userId).run()
				return writeStrike(
					{ ...env, DB: tx },
					{
						submitterId: voter.userId,
						kind: "rival",
						keyCount: 0,
						voteCount: voter.votes,
						backfill: voter.lastVoteAt < config.voteIntegrity.rival.launchedAt,
						evidenceUntil: voter.lastVoteAt,
						now,
					}
				)
			})
			recorded.push({ ...strike, submitterId: voter.userId, keyIds: [] })
		} catch (err) {
			log.error("failed to record rival strike", { userId: voter.userId, error: String(err) })
		}
	}
	return recorded
}

type StrikeKind = "ring" | "serial" | "both" | "rival" | CohortStrikeKind

export interface RecordedStrike {
	strikeId: number
	submitterId: number
	created: boolean
	repeat: boolean
	keyIds: number[]
}

function kindOf(suspects: SuspectKey[]): StrikeKind {
	const ring = suspects.some((s) => s.ring)
	const serial = suspects.some((s) => s.serial)
	if (ring && serial) return "both"
	return ring ? "ring" : "serial"
}

const mergeKinds = (a: StrikeKind, b: StrikeKind): StrikeKind => (a === b ? a : "both")

export async function recordStrikes(
	env: Env,
	suspects: SuspectKey[],
	now = Math.floor(Date.now() / 1000)
): Promise<RecordedStrike[]> {
	const bySubmitter = new Map<number, SuspectKey[]>()
	for (const suspect of suspects) {
		const group = bySubmitter.get(suspect.submitterId)
		if (group) group.push(suspect)
		else bySubmitter.set(suspect.submitterId, [suspect])
	}
	const recorded: RecordedStrike[] = []
	for (const [submitterId, group] of bySubmitter) {
		try {
			const strike = await env.DB.transaction((tx) =>
				recordSubmitterStrike({ ...env, DB: tx }, submitterId, group, now)
			)
			if (strike) recorded.push(strike)
		} catch (err) {
			log.error("failed to record vote strike", { submitterId, error: String(err) })
		}
	}
	return recorded
}

interface StrikeWrite {
	submitterId: number
	kind: StrikeKind
	keyCount: number
	voteCount: number
	backfill: boolean
	evidenceUntil: number | null
	now: number
}

const MERGE_CLASS = `CASE WHEN kind IN ('rival', ${COHORT_STRIKE_KINDS_SQL}) THEN kind ELSE 'ring' END`
const COUNTS_TOWARD_REPEAT = `kind NOT IN (${COHORT_STRIKE_KINDS_SQL})`

type WrittenStrike = Omit<RecordedStrike, "submitterId" | "keyIds">

async function writeStrike(txEnv: Env, w: StrikeWrite): Promise<WrittenStrike> {
	const tx = txEnv.DB
	const mergeable = await tx
		.prepare(
			`SELECT id, kind, repeat FROM vote_strikes
			WHERE submitter_id = ? AND undone_at IS NULL AND NOT backfill AND ${MERGE_CLASS} = ?
				AND detected_at >= ?::int
			ORDER BY detected_at DESC, id DESC LIMIT 1`
		)
		.bind(
			w.submitterId,
			w.kind === "rival" ? "rival" : "ring",
			w.now - config.voteIntegrity.mergeWindowSec
		)
		.first<{ id: number; kind: StrikeKind; repeat: boolean }>()
	if (mergeable) {
		await tx
			.prepare(
				`UPDATE vote_strikes SET key_count = key_count + ?, vote_count = vote_count + ?, kind = ?,
					evidence_until = GREATEST(evidence_until, ?::int), settled_at = NULL
				WHERE id = ?`
			)
			.bind(
				w.keyCount,
				w.voteCount,
				mergeKinds(mergeable.kind, w.kind),
				w.evidenceUntil,
				mergeable.id
			)
			.run()
		return { strikeId: mergeable.id, created: false, repeat: mergeable.repeat }
	}

	const earlier = await tx
		.prepare(
			`SELECT 1 FROM vote_strikes
			WHERE submitter_id = ? AND undone_at IS NULL AND NOT backfill AND ${COUNTS_TOWARD_REPEAT} LIMIT 1`
		)
		.bind(w.submitterId)
		.first()
	const repeat = !w.backfill && earlier !== null
	const inserted = await tx
		.prepare(
			`INSERT INTO vote_strikes (submitter_id, kind, detected_at, key_count, vote_count, repeat, backfill,
				evidence_until)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?::int) RETURNING id`
		)
		.bind(
			w.submitterId,
			w.kind,
			w.now,
			w.keyCount,
			w.voteCount,
			repeat,
			w.backfill,
			w.evidenceUntil
		)
		.first<{ id: number }>()
	if (!inserted) throw new Error(`vote strike insert returned no row for ${w.submitterId}`)
	if (repeat) await awardStrikePenaltyXp(txEnv, w.submitterId, inserted.id)
	await recordCouncilEvent(tx, {
		actorId: null,
		kind: "vote_strike",
		source: "system",
		subjectUserId: w.submitterId,
		refId: inserted.id,
		note: strikeNote({ ...w, repeat }),
		at: w.now,
	})
	return { strikeId: inserted.id, created: true, repeat }
}

async function recordSubmitterStrike(
	txEnv: Env,
	submitterId: number,
	suspects: SuspectKey[],
	now: number
): Promise<RecordedStrike | null> {
	const tx = txEnv.DB
	const locked = await tx
		.prepare(
			`SELECT id, votes_discounted_at IS NULL AS undiscounted FROM users
			WHERE id = ANY(?::int[]) ORDER BY id FOR NO KEY UPDATE`
		)
		.bind([submitterId, ...suspects.map((s) => s.userId)])
		.all<{ id: number; undiscounted: boolean }>()
	const open = new Set(locked.results.filter((r) => r.undiscounted).map((r) => r.id))
	const keys = suspects.filter((s) => open.has(s.userId))
	if (keys.length === 0) return null

	const keyIds = keys.map((k) => k.userId)
	const lastVoteAt = keys.reduce((max, k) => Math.max(max, k.lastVoteAt), 0)
	const strike = await writeStrike(txEnv, {
		submitterId,
		kind: kindOf(keys),
		keyCount: keys.length,
		voteCount: keys.reduce((sum, k) => sum + k.votes, 0),
		backfill: lastVoteAt < config.voteIntegrity.launchedAt,
		evidenceUntil: null,
		now,
	})

	await tx
		.prepare(
			`UPDATE users SET votes_discounted_at = ?, vote_strike_id = ?
			WHERE id = ANY(?::int[]) AND votes_discounted_at IS NULL`
		)
		.bind(now, strike.strikeId, keyIds)
		.run()
	return { ...strike, submitterId, keyIds }
}

export async function revokeStrikeXp(env: Env, strikeId: number): Promise<number> {
	return env.DB.transaction(async (tx) => {
		const strike = await tx
			.prepare(
				"SELECT submitter_id FROM vote_strikes WHERE id = ? AND undone_at IS NULL FOR UPDATE"
			)
			.bind(strikeId)
			.first<{ submitter_id: number }>()
		if (!strike) return 0
		const targets = await tx
			.prepare(
				`SELECT DISTINCT l.id
				FROM users u
				JOIN votes v ON v.user_id = u.id
				JOIN lyrics l ON l.id = v.lyrics_id
				WHERE u.vote_strike_id = ? AND l.submitter_id = ? AND l.deleted_at IS NULL`
			)
			.bind(strikeId, strike.submitter_id)
			.all<{ id: number }>()
		const xp = await revokeConfidenceXp(
			{ ...env, DB: tx },
			strike.submitter_id,
			targets.results.map((r) => r.id)
		)
		if (xp !== 0) {
			await tx
				.prepare("UPDATE vote_strikes SET xp_revoked = xp_revoked + ? WHERE id = ?")
				.bind(xp, strikeId)
				.run()
		}
		return xp
	})
}

export interface UnsettledStrike {
	id: number
	submitterId: number
	submitterKeyId: string
	repeat: boolean
	keyCount: number
	keyIds: number[]
}

export async function unsettledStrikes(env: Env): Promise<UnsettledStrike[]> {
	const res = await env.DB.prepare(
		`SELECT s.id, s.submitter_id, sub.key_id, s.repeat, s.key_count,
			ARRAY(SELECT u.id FROM users u WHERE u.vote_strike_id = s.id ORDER BY u.id) AS key_ids
		FROM vote_strikes s
		JOIN users sub ON sub.id = s.submitter_id
		WHERE s.settled_at IS NULL AND s.undone_at IS NULL
		ORDER BY s.id`
	).all<{
		id: number
		submitter_id: number
		key_id: string
		repeat: boolean
		key_count: number
		key_ids: number[]
	}>()
	return res.results.map((r) => ({
		id: r.id,
		submitterId: r.submitter_id,
		submitterKeyId: r.key_id,
		repeat: r.repeat,
		keyCount: r.key_count,
		keyIds: r.key_ids,
	}))
}

export async function markStrikeSettled(
	env: Env,
	strike: Pick<UnsettledStrike, "id" | "keyCount">,
	now: number
): Promise<void> {
	await env.DB.prepare(
		"UPDATE vote_strikes SET settled_at = ? WHERE id = ? AND key_count = ? AND undone_at IS NULL"
	)
		.bind(now, strike.id, strike.keyCount)
		.run()
}

export type UndoStrikeResult = "undone" | "not_found" | "already_undone"

export interface UndoneStrike {
	result: UndoStrikeResult
	keyIds: number[]
	bannedKeyIds: string[]
	submitterId: number | null
	submitterKeyId: string | null
	repeatChanged: boolean
}

export async function undoStrike(
	env: Env,
	strikeId: number,
	actorId: number,
	now = Math.floor(Date.now() / 1000)
): Promise<UndoneStrike> {
	const unchanged = (result: UndoStrikeResult): UndoneStrike => ({
		result,
		keyIds: [],
		bannedKeyIds: [],
		submitterId: null,
		submitterKeyId: null,
		repeatChanged: false,
	})
	return env.DB.transaction(async (tx) => {
		const submitter = await tx
			.prepare(
				`SELECT u.id, u.key_id FROM vote_strikes s JOIN users u ON u.id = s.submitter_id
				WHERE s.id = ? FOR UPDATE OF u`
			)
			.bind(strikeId)
			.first<{ id: number; key_id: string }>()
		if (!submitter) return unchanged("not_found")
		const strike = await tx
			.prepare("SELECT detected_at, repeat, undone_at FROM vote_strikes WHERE id = ? FOR UPDATE")
			.bind(strikeId)
			.first<{ detected_at: number; repeat: boolean; undone_at: number | null }>()
		if (!strike) return unchanged("not_found")
		if (strike.undone_at !== null) return unchanged("already_undone")

		await tx
			.prepare("UPDATE vote_strikes SET undone_at = ?, undone_by = ? WHERE id = ?")
			.bind(now, actorId, strikeId)
			.run()
		const banned = await tx
			.prepare(
				`SELECT key_id FROM users WHERE ban_cohort_id = ? AND banned_at IS NOT NULL
				ORDER BY id FOR NO KEY UPDATE`
			)
			.bind(strikeId)
			.all<{ key_id: string }>()
		await tx
			.prepare(
				"UPDATE vote_strike_holds SET released = TRUE, released_at = COALESCE(released_at, ?) WHERE strike_id = ?"
			)
			.bind(now, strikeId)
			.run()
		const keys = await tx
			.prepare("UPDATE users SET votes_discounted_at = NULL WHERE vote_strike_id = ? RETURNING id")
			.bind(strikeId)
			.all<{ id: number }>()
		const txEnv = { ...env, DB: tx }
		await revokeStrikePenaltyXp(txEnv, strikeId)
		const lifted = await liftLaterRepeats(txEnv, submitter.id, strikeId, strike.detected_at)
		await recordCouncilEvent(tx, {
			actorId,
			kind: "vote_strike_undo",
			source: "web",
			subjectUserId: submitter.id,
			refId: strikeId,
			note: null,
			at: now,
		})
		return {
			result: "undone",
			keyIds: keys.results.map((k) => k.id).sort((a, b) => a - b),
			bannedKeyIds: banned.results.map((k) => k.key_id),
			submitterId: submitter.id,
			submitterKeyId: submitter.key_id,
			repeatChanged: strike.repeat || lifted > 0,
		}
	})
}

async function liftLaterRepeats(
	txEnv: Env,
	submitterId: number,
	undoneId: number,
	undoneAt: number
): Promise<number> {
	const live = await txEnv.DB.prepare(
		`SELECT id, detected_at, repeat, (NOT backfill AND ${COUNTS_TOWARD_REPEAT}) AS counts
		FROM vote_strikes
		WHERE submitter_id = ? AND undone_at IS NULL
		ORDER BY detected_at, id FOR UPDATE`
	)
		.bind(submitterId)
		.all<{ id: number; detected_at: number; repeat: boolean; counts: boolean }>()
	let earlierLive = false
	let lifted = 0
	for (const s of live.results) {
		const later = s.detected_at > undoneAt || (s.detected_at === undoneAt && s.id > undoneId)
		if (later && s.repeat && !earlierLive) {
			await txEnv.DB.prepare("UPDATE vote_strikes SET repeat = FALSE WHERE id = ?").bind(s.id).run()
			await revokeStrikePenaltyXp(txEnv, s.id)
			lifted++
		}
		if (s.counts) earlierLive = true
	}
	return lifted
}

export async function votersOn(env: Env, lyricsIds: number[]): Promise<number[]> {
	if (lyricsIds.length === 0) return []
	const res = await env.DB.prepare(
		"SELECT DISTINCT user_id FROM votes WHERE lyrics_id = ANY(?::int[]) ORDER BY user_id"
	)
		.bind(lyricsIds)
		.all<{ user_id: number }>()
	return res.results.map((r) => r.user_id)
}

export async function lyricsVotedByKeys(env: Env, keyIds: number[]): Promise<number[]> {
	if (keyIds.length === 0) return []
	const res = await env.DB.prepare(
		`SELECT DISTINCT l.id FROM votes v
		JOIN lyrics l ON l.id = v.lyrics_id
		WHERE v.user_id = ANY(?::int[]) AND l.deleted_at IS NULL
		ORDER BY l.id`
	)
		.bind(keyIds)
		.all<{ id: number }>()
	return res.results.map((r) => r.id)
}

export interface StaleLoyalLyric {
	id: number
	submitterId: number | null
}

export async function staleLoyalLyrics(env: Env): Promise<StaleLoyalLyric[]> {
	const res = await env.DB.prepare(
		`SELECT l.id, l.submitter_id FROM lyrics l
		WHERE l.deleted_at IS NULL
			AND (l.upvotes > 0 OR l.loyal_only)
			AND (
				l.loyal_only IS DISTINCT FROM ${LOYAL_ONLY_EXPR_JOINED}
				OR (l.loyal_only AND EXISTS (
					SELECT 1 FROM contribution_events e
					WHERE e.ref_type = 'lyric' AND e.ref_id = l.id AND e.user_id = l.submitter_id
						AND e.kind IN ('reached-medium', 'reached-high', 'first-for-song')
				))
			)
		ORDER BY l.id`
	).all<{ id: number; submitter_id: number | null }>()
	return res.results.map((r) => ({ id: r.id, submitterId: r.submitter_id }))
}

export interface StrikeSummary {
	kind: string
	keyCount: number
	voteCount: number
	repeat: boolean
	backfill: boolean
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`

export function strikeNote(s: StrikeSummary): string {
	const base =
		s.kind === "rival"
			? `rival: ${count(s.voteCount, "vote")}`
			: `${s.kind}: ${count(s.keyCount, "key")}, ${count(s.voteCount, "vote")}`
	if (s.repeat) return `${base} (repeat)`
	return s.backfill ? `${base} (history before launch)` : base
}

export async function hasAnyStrike(env: Env): Promise<boolean> {
	return (
		(await env.DB.prepare(
			`SELECT 1 FROM vote_strikes WHERE ${COUNTS_TOWARD_REPEAT} LIMIT 1`
		).first()) !== null
	)
}

export async function hasRivalStrike(env: Env): Promise<boolean> {
	return (
		(await env.DB.prepare("SELECT 1 FROM vote_strikes WHERE kind = 'rival' LIMIT 1").first()) !==
		null
	)
}

async function recordStrikeKeys(
	tx: D1Compat,
	strikeId: number,
	userIds: number[],
	acted: boolean
): Promise<void> {
	if (userIds.length === 0) return
	await tx
		.prepare(
			`INSERT INTO vote_strike_holds (strike_id, user_id, acted, acted_at)
			SELECT ?, unnest(?::int[]), ?, CASE WHEN ? THEN ${NOW_EPOCH} END ON CONFLICT DO NOTHING`
		)
		.bind(strikeId, userIds, acted, acted)
		.run()
}

export interface CohortStrikeWrite {
	kind: CohortStrikeKind
	submitterId: number
	keyCount: number
	voteCount: number
	heldIds: number[]
	actedIds: number[]
	evidence: CohortEvidence
	now: number
}

export async function recordCohortStrike(env: Env, w: CohortStrikeWrite): Promise<number> {
	return env.DB.transaction(async (tx) => {
		const inserted = await tx
			.prepare(
				`INSERT INTO vote_strikes (submitter_id, kind, detected_at, key_count, vote_count, repeat, backfill,
					evidence_until, evidence, settled_at)
				VALUES (?, ?, ?, ?, ?, FALSE, FALSE, ?::int, jsonb_build_array(?::jsonb), ?) RETURNING id`
			)
			.bind(
				w.submitterId,
				w.kind,
				w.now,
				w.keyCount,
				w.voteCount,
				w.evidence.windowEnd,
				JSON.stringify(w.evidence),
				w.now
			)
			.first<{ id: number }>()
		if (!inserted) throw new Error(`cohort strike insert returned no row for ${w.submitterId}`)
		await recordStrikeKeys(tx, inserted.id, w.heldIds, false)
		await recordStrikeKeys(tx, inserted.id, w.actedIds, true)
		await recordCouncilEvent(tx, {
			actorId: null,
			kind: CASE_EVENT_OF[w.kind],
			source: "system",
			subjectUserId: w.submitterId,
			refId: inserted.id,
			note: cohortNote(w.evidence),
			at: w.now,
		})
		return inserted.id
	})
}

export type HeldBanResult =
	| { result: "ban"; keyIds: string[] }
	| { result: "not_found" | "already_undone" | "nothing_held" }

export async function claimHeldKeysForBan(
	env: Env,
	strikeId: number,
	actorId: number,
	now = Math.floor(Date.now() / 1000)
): Promise<HeldBanResult> {
	return env.DB.transaction(async (tx) => {
		await lockStrikeSubmitter(tx, strikeId)
		const strike = await tx
			.prepare("SELECT submitter_id, undone_at FROM vote_strikes WHERE id = ? FOR UPDATE")
			.bind(strikeId)
			.first<{ submitter_id: number; undone_at: number | null }>()
		if (!strike) return { result: "not_found" }
		if (strike.undone_at !== null) return { result: "already_undone" }
		const held = await tx
			.prepare(
				`SELECT u.key_id FROM vote_strike_holds h
				JOIN users u ON u.id = h.user_id
				WHERE h.strike_id = ? AND ${CLAIMABLE_HOLD}
				ORDER BY u.id`
			)
			.bind(strikeId)
			.all<{ key_id: string }>()
		if (held.results.length === 0) return { result: "nothing_held" }
		await tx
			.prepare(
				`UPDATE vote_strike_holds h SET acted = TRUE, acted_at = ${NOW_EPOCH} FROM users u
				WHERE h.strike_id = ? AND u.id = h.user_id AND u.key_id = ANY(?::text[])`
			)
			.bind(
				strikeId,
				held.results.map((r) => r.key_id)
			)
			.run()
		await recordCouncilEvent(tx, {
			actorId,
			kind: "vote_held_ban",
			source: "web",
			subjectUserId: strike.submitter_id,
			refId: strikeId,
			note: `${held.results.length} held ${held.results.length === 1 ? "key" : "keys"}`,
			at: now,
		})
		return { result: "ban", keyIds: held.results.map((r) => r.key_id) }
	})
}

export async function leftoverCohortBans(env: Env, strikeId: number): Promise<string[]> {
	const res = await env.DB.prepare(
		`SELECT u.key_id FROM users u
		JOIN vote_strikes s ON s.id = u.ban_cohort_id
		WHERE u.ban_cohort_id = ? AND u.banned_at IS NOT NULL AND s.undone_at IS NOT NULL
		ORDER BY u.id`
	)
		.bind(strikeId)
		.all<{ key_id: string }>()
	return res.results.map((r) => r.key_id)
}

export async function releaseStrikeKeys(
	tx: D1Compat,
	userIds: number[],
	opts: { banCohortFamilyOnly: boolean }
): Promise<void> {
	if (userIds.length === 0) return
	await tx
		.prepare(
			`UPDATE vote_strike_holds h SET released = TRUE, released_at = ${NOW_EPOCH}
			FROM users u
			WHERE u.id = h.user_id AND h.user_id = ANY(?::int[]) AND NOT h.released
				AND (NOT ? OR (u.ban_cohort_id IS NOT NULL AND ${sameFamilySql("h.strike_id", "u.ban_cohort_id")}))`
		)
		.bind(userIds, opts.banCohortFamilyOnly)
		.run()
}

export async function unfinishedCohortBans(
	env: Env,
	opts: { liveKinds: CohortStrikeKind[] }
): Promise<{ strikeId: number; keyIds: string[] }[]> {
	const res = await env.DB.prepare(
		`SELECT s.id, array_agg(u.key_id ORDER BY u.id) AS key_ids
		FROM vote_strikes s
		JOIN vote_strike_holds h ON h.strike_id = s.id AND h.acted AND NOT h.released
			AND (s.kind = ANY(?::text[])
				OR EXISTS (SELECT 1 FROM council_events e WHERE e.kind = 'vote_held_ban' AND e.ref_id = s.id))
		JOIN users u ON u.id = h.user_id
		WHERE s.kind IN (${COHORT_STRIKE_KINDS_SQL}) AND s.undone_at IS NULL
			AND NOT EXISTS (SELECT 1 FROM vote_strike_holds r WHERE r.user_id = u.id AND r.released
				AND ${sameFamilySql("r.strike_id", "s.id")})
			AND u.banned_at IS NULL
		GROUP BY s.id
		ORDER BY s.id`
	)
		.bind(opts.liveKinds)
		.all<{ id: number; key_ids: string[] }>()
	return res.results.map((r) => ({ strikeId: r.id, keyIds: r.key_ids }))
}

export async function unfinishedCohortUnbans(env: Env): Promise<string[]> {
	const res = await env.DB.prepare(
		`SELECT u.key_id FROM users u
		JOIN vote_strikes s ON s.id = u.ban_cohort_id
		WHERE u.banned_at IS NOT NULL AND s.undone_at IS NOT NULL
		ORDER BY u.id`
	).all<{ key_id: string }>()
	return res.results.map((r) => r.key_id)
}

export async function releasedKeys(
	tx: D1Compat,
	userIds: number[],
	strikeId: number
): Promise<Set<number>> {
	const res = await tx
		.prepare(
			`SELECT DISTINCT user_id FROM vote_strike_holds
			WHERE released AND user_id = ANY(?::int[]) AND ${sameFamilySql("strike_id", "?::int")}`
		)
		.bind(userIds, strikeId)
		.all<{ user_id: number }>()
	return new Set(res.results.map((r) => r.user_id))
}

export async function addStrikeHolds(
	env: Env,
	strikeId: number,
	userIds: number[],
	now: number
): Promise<void> {
	await env.DB.transaction(async (tx) => {
		await lockStrikeSubmitter(tx, strikeId)
		const strike = await tx
			.prepare(
				`SELECT submitter_id, kind, evidence -> 0 AS evidence FROM vote_strikes
				WHERE id = ? AND undone_at IS NULL FOR UPDATE`
			)
			.bind(strikeId)
			.first<{ submitter_id: number; kind: CohortStrikeKind; evidence: CohortEvidence | null }>()
		if (!strike?.evidence) return
		await recordStrikeKeys(tx, strikeId, userIds, false)
		const held = await tx
			.prepare("SELECT COUNT(*) AS n FROM vote_strike_holds WHERE strike_id = ? AND NOT acted")
			.bind(strikeId)
			.first<{ n: number | string }>()
		const evidence: CohortEvidence = { ...strike.evidence, heldCount: Number(held?.n ?? 0) }
		await tx
			.prepare(
				"UPDATE vote_strikes SET evidence = jsonb_set(evidence, '{0}', ?::jsonb) WHERE id = ?"
			)
			.bind(JSON.stringify(evidence), strikeId)
			.run()
		await recordCouncilEvent(tx, {
			actorId: null,
			kind: CASE_EVENT_OF[strike.kind],
			source: "system",
			subjectUserId: strike.submitter_id,
			refId: strikeId,
			note: `${userIds.length} more ${userIds.length === 1 ? "key" : "keys"} joined this case. ${cohortNote(evidence)}`,
			at: now,
		})
	})
}

async function lockStrikeSubmitter(tx: D1Compat, strikeId: number): Promise<void> {
	await tx
		.prepare(
			"SELECT u.id FROM vote_strikes s JOIN users u ON u.id = s.submitter_id WHERE s.id = ? FOR KEY SHARE OF u"
		)
		.bind(strikeId)
		.run()
}
