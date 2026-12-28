import { config } from "@/config"
import { uncreditedSince } from "@/db/ai-songs"
import {
	COUNTED_VOTER_PREDICATE,
	COUNTED_VOTE_PREDICATE,
	NOW_EPOCH,
	RIVAL_DOWNVOTE_EXPR,
	councilMember,
	countedFrom,
	freshKeyExempt,
	holdsStanding,
	inConsensus,
	probationEndsAt,
} from "@/db/predicates"
import type { D1Compat } from "@/infra/database"
import type { Env } from "@/types"

const { earlyVoters, minNet, minConfirmers, maxRefreshPasses } = config.standing

const rankedVotes = (
	lyricFilter: string
) => `SELECT v.user_id, v.lyrics_id, v.vote, v.created_at, v.first_cast_at,
		${countedFrom("v")} AS counted_from,
		ROW_NUMBER() OVER (PARTITION BY v.lyrics_id ORDER BY ${countedFrom("v")}, v.user_id) AS early_rank
	FROM votes v
	JOIN users u ON u.id = v.user_id
	WHERE v.is_self_vote = 0 AND ${COUNTED_VOTE_PREDICATE} AND ${lyricFilter}`

const HOLDS_STANDING = holdsStanding("u")

const VERDICT =
	"CASE WHEN vl.committee_approved_at IS NOT NULL THEN 1 ELSE SIGN(vl.effective_score)::int END"
const HAS_VERDICT = (l: string) => `(${l}committee_approved_at IS NOT NULL OR ${inConsensus(l)})`

const sealCutoff = () =>
	config.standing.sealCutoff
		? "AND (vl.committee_approved_at IS NULL OR r.counted_from < vl.committee_approved_at)"
		: ""

export const confirmedEarlyVotesSql = ({
	lyricScope = "TRUE",
	confirmer = HOLDS_STANDING,
	forStanding = false,
}: {
	lyricScope?: string
	confirmer?: string
	forStanding?: boolean
} = {}) => `SELECT r.user_id, r.lyrics_id, r.vote,
		vl.submitter_id, ${VERDICT} AS verdict${forStanding ? ", r.created_at > r.first_cast_at AS changed, r.counted_from" : ""}
	FROM (${rankedVotes(`v.lyrics_id IN (SELECT id FROM lyrics WHERE ${HAS_VERDICT("")}) AND ${lyricScope}`)}) r
	JOIN lyrics vl ON vl.id = r.lyrics_id
	WHERE r.early_rank <= ${earlyVoters} AND ${HAS_VERDICT("vl.")}
		AND NOT ${uncreditedSince("vl.video_id", "r.counted_from")}
		${forStanding ? sealCutoff() : ""}
		AND (vl.committee_approved_at IS NOT NULL OR (
			SELECT COUNT(*) FROM votes v
			JOIN users u ON u.id = v.user_id
			WHERE v.lyrics_id = r.lyrics_id AND v.user_id <> r.user_id AND v.is_self_vote = 0
				AND ${countedFrom("v")} > r.counted_from AND v.vote = ${VERDICT} AND ${COUNTED_VOTE_PREDICATE} AND ${confirmer}
		) >= ${minConfirmers})`

const earnedSql = () => `WITH early AS (${confirmedEarlyVotesSql({
	confirmer: `(u.id = ANY(?::int[]) OR ${councilMember("u.id")})`,
	forStanding: true,
})}),
	changed AS (
		SELECT v.user_id, vl.submitter_id, v.created_at AS at
		FROM votes v
		JOIN users u ON u.id = v.user_id
		JOIN lyrics vl ON vl.id = v.lyrics_id
		WHERE v.is_self_vote = 0 AND v.created_at > v.first_cast_at AND ${HAS_VERDICT("vl.")}
			AND ${COUNTED_VOTER_PREDICATE} AND NOT ${RIVAL_DOWNVOTE_EXPR}
			AND NOT ${uncreditedSince("vl.video_id", "v.created_at")}
	),
	points AS (
		SELECT user_id, submitter_id, CASE WHEN vote = verdict THEN 1 ELSE -1 END AS point,
			counted_from AS at
		FROM early WHERE NOT changed
		UNION ALL
		SELECT user_id, submitter_id, -1, at FROM changed
	),
	running AS (
		SELECT user_id, submitter_id, point, at,
			SUM(point) OVER (PARTITION BY user_id ORDER BY at, point DESC, submitter_id) AS net_so_far
		FROM points
	)
	SELECT user_id, SUM(point)::int AS net, MIN(at) FILTER (WHERE net_so_far >= ${minNet}) AS qualified_at
	FROM running
	GROUP BY user_id
	HAVING SUM(point) >= ${minNet}
		AND COUNT(DISTINCT submitter_id) FILTER (WHERE point = 1) >= 2
	ORDER BY net DESC, qualified_at, user_id`

export interface StandingRefresh {
	flipped: number[]
	passes: number
	added: number
	deferred: number
	left: number
}

async function grantUntilStable(env: Env, start: number[], admit: (id: number) => boolean) {
	const granted = new Set(start)
	let passes = 0
	while (passes < maxRefreshPasses) {
		passes++
		const earned = await env.DB.prepare(earnedSql())
			.bind([...granted])
			.all<{ user_id: number }>()
		const before = granted.size
		for (const r of earned.results) {
			const id = Number(r.user_id)
			if (!granted.has(id) && admit(id)) granted.add(id)
		}
		if (granted.size === before) break
	}
	return { granted, passes }
}

async function newStandingBudget(env: Env) {
	const { maxNew, newWindowSec } = config.standing
	const rows = await env.DB.prepare(
		`SELECT u.id, u.standing_at IS NOT NULL AS holder, ${freshKeyExempt("u")} AS exempt,
			COALESCE(u.standing_at > ${NOW_EPOCH} - ?, FALSE) AS recent
		FROM users u WHERE u.standing_at IS NOT NULL OR ${freshKeyExempt("u")}`
	)
		.bind(newWindowSec)
		.all<{ id: number; holder: boolean; exempt: boolean; recent: boolean }>()
	const holders = new Set<number>()
	const exempt = new Set<number>()
	let recent = 0
	for (const r of rows.results) {
		const id = Number(r.id)
		if (r.holder) holders.add(id)
		if (r.exempt) exempt.add(id)
		else if (r.recent) recent++
	}
	return { holders, exempt, budget: Math.max(0, maxNew - recent) }
}

export async function refreshStanding(env: Env): Promise<StandingRefresh> {
	const { holders, exempt, budget } = await newStandingBudget(env)
	const open = await grantUntilStable(env, [], () => true)
	const kept = new Set([...open.granted].filter((id) => holders.has(id) || exempt.has(id)))
	const unpaced = open.granted.size - kept.size
	if (unpaced <= budget) {
		const flipped = await writeStanding(env, [...open.granted])
		return { flipped, passes: open.passes, added: unpaced, deferred: 0, left: budget - unpaced }
	}
	const deferred = new Set<number>()
	let added = 0
	const paced = await grantUntilStable(env, [], (id) => {
		if (!open.granted.has(id)) return false
		if (kept.has(id)) return true
		if (added < budget) {
			added++
			return true
		}
		deferred.add(id)
		return false
	})
	for (const id of kept) paced.granted.add(id)
	const flipped = await writeStanding(env, [...paced.granted])
	return {
		flipped,
		passes: open.passes + paced.passes,
		added,
		deferred: deferred.size,
		left: budget - added,
	}
}

function writeStanding(env: Env, granted: number[]): Promise<number[]> {
	return env.DB.transaction(async (tx) => {
		const flipped = await tx
			.prepare(
				`WITH target AS (
					SELECT u.id, ((u.id = ANY(?::int[]) OR ${councilMember("u.id")})
						AND u.banned_at IS NULL AND u.votes_discounted_at IS NULL) AS has_standing
					FROM users u
				)
				UPDATE users SET standing_at = CASE WHEN t.has_standing THEN ${NOW_EPOCH} END
				FROM target t
				WHERE users.id = t.id AND (users.standing_at IS NOT NULL) <> t.has_standing
				RETURNING users.id`
			)
			.bind(granted)
			.all<{ id: number }>()
		const ids = flipped.results.map((r) => Number(r.id))
		const settled = await tx
			.prepare(
				`SELECT u.id FROM users u
				WHERE ${probationEndsAt("u")} <= ${NOW_EPOCH}
					AND EXISTS (
						SELECT 1 FROM votes v JOIN lyrics l ON l.id = v.lyrics_id
						WHERE v.user_id = u.id AND l.deleted_at IS NULL
							AND COALESCE(l.score_updated_at, 0) < ${probationEndsAt("u")}
					)`
			)
			.all<{ id: number }>()
		const stale = [...new Set([...ids, ...settled.results.map((r) => Number(r.id))])]
		if (stale.length > 0) await markVotedLyricsStale(tx, stale)
		return ids
	})
}

function markVotedLyricsStale(tx: D1Compat, userIds: number[]) {
	return tx
		.prepare(
			`WITH target AS (
				SELECT id FROM lyrics
				WHERE deleted_at IS NULL
					AND id IN (SELECT lyrics_id FROM votes WHERE user_id = ANY(?::int[]))
				ORDER BY id
				FOR NO KEY UPDATE
			)
			UPDATE lyrics SET score_gen = lyrics.score_gen + 1
			FROM target WHERE lyrics.id = target.id`
		)
		.bind(userIds)
		.run()
}
