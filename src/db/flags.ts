import { config } from "@/config"
import { aiFlag, aiSong } from "@/db/ai-songs"
import { isCommittee } from "@/db/committee"
import { type CouncilEventKind, type CouncilSource, recordCouncilEvent } from "@/db/council-events"
import { invalidateCacheForLyric, softDeleteLyrics } from "@/db/lyrics"
import {
	COUNTED_VOTER_PREDICATE,
	COUNTED_VOTE_PREDICATE,
	NOW_EPOCH,
	hasStanding,
} from "@/db/predicates"
import {
	type CaseSource,
	type CaseStatus,
	closeCase,
	closeOpenCasesForLyrics,
	insertOpenCase,
	lockLyricCases,
} from "@/db/report-cases"
import { updateReputations } from "@/db/reputation"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"

const log = new Logger("db")
const { reportHide } = config.moderation

const reasonList = reportHide.reasons.map(() => "?").join(", ")

const qualifyingReports = (asOf: string) => `JOIN users u ON u.id = r.user_id
	WHERE r.reason IN (${reasonList})
		AND ${hasStanding("u")} AND ${COUNTED_VOTER_PREDICATE}
		AND r.created_at > COALESCE(
			(SELECT MAX(kept.decided_at) FROM report_cases kept
				WHERE kept.lyrics_id = r.lyrics_id AND kept.source = 'reports' AND kept.status = 'kept'
					AND kept.decided_at <= ${asOf}),
			0
		)
		AND (
			SELECT COUNT(*) FROM reports prior
			WHERE prior.user_id = r.user_id AND prior.reason IN (${reasonList})
				AND prior.created_at > r.created_at - 86400
				AND (prior.created_at, prior.id) < (r.created_at, r.id)
		) < ${reportHide.perDay}`

const QUALIFYING_PARAMS = [...reportHide.reasons, ...reportHide.reasons]

const CONFLICT_EXPR = `CASE
	WHEN l.submitter_id = ? THEN 'submitter'
	WHEN EXISTS (SELECT 1 FROM reports cr WHERE cr.lyrics_id = l.id AND cr.user_id = ?) THEN 'reporter'
END`

const CASE_VOTE_KIND: Record<CaseSource, { against: CouncilEventKind; keep: CouncilEventKind }> = {
	reports: { against: "flag_remove", keep: "flag_keep" },
	votes: { against: "vote_case_hide", keep: "vote_case_keep" },
}

const conflictParams = (userId: number | null) => [userId, userId]

export type FlagReason = (typeof reportHide.reasons)[number]

type FlagConflict = "submitter" | "reporter" | null

interface FlagReport {
	id: number
	reason: FlagReason
	details: string | null
	reporterId: number
	createdAt: number
}

interface VoteCaseDownvoter {
	voterId: number
	keyAgeDays: number
	standing: boolean
	votedAt: number
}

export interface VoteCaseVotes {
	up: number
	down: number
	standingUp: number
	standingDown: number
	effectiveScore: number
	downvoters: VoteCaseDownvoter[]
}

export interface OpenFlag {
	id: number
	source: CaseSource
	lyricsId: number
	videoId: string
	song: string
	artist: string
	aiGenerated?: boolean
	submitterId: number | null
	openedAt: number
	reports: FlagReport[]
	removerIds: number[]
	keeperIds: number[]
	conflict: FlagConflict
	votes?: VoteCaseVotes
}

interface RecentFlag extends OpenFlag {
	status: CaseStatus
	decidedAt: number | null
}

export interface FlagTally {
	removals: number
	keeps: number
}

export type FlagVoteResult =
	| ({ ok: true; status: "open" } & FlagTally)
	| ({ ok: true; status: "removed"; lyricsId: number } & FlagTally)
	| ({ ok: true; status: "kept"; lyricsId: number } & FlagTally)
	| ({ ok: true; status: "hidden"; lyricsId: number } & FlagTally)
	| { ok: false; reason: "not_committee" | "not_found" | "already_decided" | "conflict" }

async function hasQualifyingReports(tx: D1Compat, lyricsId: number): Promise<boolean> {
	const count = await tx
		.prepare(
			`SELECT COUNT(*)::INTEGER AS n FROM reports r ${qualifyingReports(NOW_EPOCH)}
				AND r.lyrics_id = ?
				AND EXISTS (SELECT 1 FROM lyrics l WHERE l.id = r.lyrics_id AND l.deleted_at IS NULL)`
		)
		.bind(...QUALIFYING_PARAMS, lyricsId)
		.first<{ n: number }>()
	return (count?.n ?? 0) >= reportHide.threshold
}

export function openCaseIfQualified(env: Env, lyricsId: number): Promise<number | null> {
	return env.DB.transaction(async (tx) => {
		await lockLyricCases(tx, lyricsId)
		if (!(await hasQualifyingReports(tx, lyricsId))) return null
		return insertOpenCase(tx, lyricsId, "reports")
	})
}

const unqualifiedOpenCases = (scope: string) => `SELECT c.lyrics_id FROM report_cases c
	WHERE c.status = 'open' AND c.source = 'reports' ${scope}
		AND (SELECT COUNT(*) FROM reports r ${qualifyingReports(NOW_EPOCH)}
			AND r.lyrics_id = c.lyrics_id) < ${reportHide.threshold}
	ORDER BY c.lyrics_id`

export async function lapseUnqualifiedCases(env: Env): Promise<number[]> {
	const candidates = await env.DB.prepare(unqualifiedOpenCases(""))
		.bind(...QUALIFYING_PARAMS)
		.all<{ lyrics_id: number }>()
	if (candidates.results.length === 0) return []
	const lapsed = await env.DB.transaction(async (tx) => {
		const ids = candidates.results.map((r) => Number(r.lyrics_id))
		for (const id of ids) await lockLyricCases(tx, id)
		const still = await tx
			.prepare(unqualifiedOpenCases("AND c.lyrics_id = ANY(?::int[])"))
			.bind(ids, ...QUALIFYING_PARAMS)
			.all<{ lyrics_id: number }>()
		return closeOpenCasesForLyrics(
			tx,
			still.results.map((r) => Number(r.lyrics_id)),
			"reports",
			"lapsed"
		)
	})
	env.LOOKUP_PURGE?.enqueue(lapsed)
	for (const lyricsId of lapsed) {
		await invalidateCacheForLyric(env, lyricsId).catch((err) =>
			log.error("lapsed case eviction failed", { lyricsId, error: String(err) })
		)
	}
	if (lapsed.length > 0) log.warn("report cases lapsed", { lyrics: lapsed })
	return lapsed
}

export async function reopenCasesReportedBy(env: Env, userIds: number[]): Promise<void> {
	const reported = await env.DB.prepare(
		`SELECT DISTINCT r.lyrics_id FROM reports r
		JOIN lyrics l ON l.id = r.lyrics_id AND l.deleted_at IS NULL
		WHERE r.user_id = ANY(?::int[])
		ORDER BY r.lyrics_id`
	)
		.bind(userIds)
		.all<{ lyrics_id: number }>()
	for (const { lyrics_id } of reported.results) {
		const lyricsId = Number(lyrics_id)
		try {
			if ((await openCaseIfQualified(env, lyricsId)) !== null) {
				await invalidateCacheForLyric(env, lyricsId)
			}
		} catch (err) {
			log.error("report case reopen failed", { lyricsId, error: String(err) })
		}
	}
}

export async function castFlagVote(
	env: Env,
	caseId: number,
	voterId: number,
	remove: boolean,
	note: string | null,
	source: CouncilSource,
	opts: { reportsOnly?: boolean } = {}
): Promise<FlagVoteResult> {
	if (!(await isCommittee(env, voterId))) return { ok: false, reason: "not_committee" }
	let penalised: number | null = null
	const result = await env.DB.transaction(async (tx): Promise<FlagVoteResult> => {
		const target = await tx
			.prepare("SELECT lyrics_id FROM report_cases WHERE id = ?")
			.bind(caseId)
			.first<{ lyrics_id: number }>()
		if (!target) return { ok: false, reason: "not_found" }
		await lockLyricCases(tx, Number(target.lyrics_id))

		const flag = await tx
			.prepare(
				`SELECT c.id, c.lyrics_id, c.status, c.source, l.submitter_id, ${CONFLICT_EXPR} AS conflict
					FROM report_cases c JOIN lyrics l ON l.id = c.lyrics_id
					WHERE c.id = ? FOR UPDATE OF c`
			)
			.bind(...conflictParams(voterId), caseId)
			.first<{
				id: number
				lyrics_id: number
				status: string
				source: CaseSource
				submitter_id: number | null
				conflict: FlagConflict
			}>()
		if (!flag || (opts.reportsOnly && flag.source !== "reports"))
			return { ok: false, reason: "not_found" }
		if (flag.status !== "open") return { ok: false, reason: "already_decided" }
		const lyricsId = Number(flag.lyrics_id)

		if (flag.conflict) return { ok: false, reason: "conflict" }

		const changed = await tx
			.prepare(
				`INSERT INTO report_case_votes (case_id, voter_id, remove, note) VALUES (?, ?, ?, ?)
					ON CONFLICT (case_id, voter_id) DO UPDATE SET remove = EXCLUDED.remove, note = EXCLUDED.note
					WHERE report_case_votes.remove IS DISTINCT FROM EXCLUDED.remove
					RETURNING voter_id`
			)
			.bind(caseId, voterId, remove, note)
			.first<{ voter_id: number }>()
		if (changed) {
			await recordCouncilEvent(tx, {
				actorId: voterId,
				kind: remove ? CASE_VOTE_KIND[flag.source].against : CASE_VOTE_KIND[flag.source].keep,
				source,
				lyricsId,
				refId: caseId,
				note,
			})
		}

		const counts = await tx
			.prepare(
				`SELECT COUNT(*) FILTER (WHERE remove)::INTEGER AS removals,
						COUNT(*) FILTER (WHERE NOT remove)::INTEGER AS keeps
					FROM report_case_votes WHERE case_id = ?`
			)
			.bind(caseId)
			.first<FlagTally>()
		const tally = { removals: counts?.removals ?? 0, keeps: counts?.keeps ?? 0 }

		if (!remove) {
			await closeCase(tx, caseId, "kept")
			return { ok: true, status: "kept", lyricsId, ...tally }
		}

		if (tally.removals < config.council.reportFlags.removals)
			return { ok: true, status: "open", ...tally }

		if (flag.source === "votes") {
			await closeCase(tx, caseId, "hidden")
			await tx
				.prepare(
					`UPDATE lyrics SET council_hidden_at = ${NOW_EPOCH} WHERE id = ? AND council_hidden_at IS NULL`
				)
				.bind(lyricsId)
				.run()
			if (flag.submitter_id !== null) penalised = Number(flag.submitter_id)
			return { ok: true, status: "hidden", lyricsId, ...tally }
		}

		await closeCase(tx, caseId, "removed")
		await softDeleteLyrics(
			{ ...env, DB: tx },
			lyricsId,
			voterId,
			"admin",
			"council flag: removed",
			{
				deferReputation: true,
			}
		)
		if (flag.submitter_id !== null) penalised = Number(flag.submitter_id)
		return { ok: true, status: "removed", lyricsId, ...tally }
	})
	if (penalised !== null) await updateReputations(env, [penalised])
	return result
}

interface FlagRow {
	id: number
	source: CaseSource
	lyrics_id: number
	video_id: string
	song: string
	artist: string
	ai_generated: boolean
	submitter_id: number | null
	opened_at: number
	status: CaseStatus
	decided_at: number | null
	reports: FlagReport[]
	votes: VoteCaseVotes | null
	remover_ids: number[]
	keeper_ids: number[]
	conflict: FlagConflict
}

async function listFlags(
	env: Env,
	viewerId: number | null,
	where: string,
	params: unknown[]
): Promise<RecentFlag[]> {
	const rows = await env.DB.prepare(
		`SELECT c.id, c.source, c.lyrics_id, l.video_id, l.song, l.artist, l.submitter_id,
				${aiSong("l.video_id")} AS ai_generated, c.opened_at, c.status, c.decided_at,
				CASE WHEN c.source = 'votes' THEN json_build_object(
					'up', l.upvotes, 'down', (
						SELECT COUNT(*) FROM votes v JOIN users u ON u.id = v.user_id
						WHERE v.lyrics_id = l.id AND v.vote = -1 AND v.is_self_vote = 0
							AND ${COUNTED_VOTE_PREDICATE}
					),
					'standingUp', l.standing_up, 'standingDown', l.standing_down,
					'effectiveScore', l.effective_score,
					'downvoters', COALESCE((
						SELECT json_agg(json_build_object(
							'voterId', d.user_id, 'keyAgeDays', d.key_age_days,
							'standing', d.standing, 'votedAt', d.first_cast_at
						) ORDER BY d.first_cast_at, d.user_id)
						FROM (
							SELECT v.user_id, v.first_cast_at, ${hasStanding("u")} AS standing,
								(${NOW_EPOCH} - u.created_at) / 86400 AS key_age_days
							FROM votes v JOIN users u ON u.id = v.user_id
							WHERE v.lyrics_id = l.id AND v.vote = -1 AND v.is_self_vote = 0
								AND ${COUNTED_VOTE_PREDICATE}
							ORDER BY v.first_cast_at, v.user_id
							LIMIT ${config.council.voteCases.downvoterLimit}
						) d
					), '[]')
				) END AS votes,
				CASE WHEN c.source = 'votes' THEN '[]' ELSE COALESCE((
					SELECT json_agg(json_build_object(
						'id', r.id, 'reason', r.reason, 'details', r.details,
						'reporterId', r.user_id, 'createdAt', r.created_at
					) ORDER BY r.created_at, r.id)
					FROM reports r ${qualifyingReports("c.opened_at")}
						AND r.lyrics_id = c.lyrics_id
						AND r.created_at <= COALESCE(c.decided_at, r.created_at)
				), '[]') END AS reports,
				COALESCE(
					ARRAY_AGG(cv.voter_id ORDER BY cv.created_at, cv.voter_id) FILTER (WHERE cv.remove),
					'{}'
				) AS remover_ids,
				COALESCE(
					ARRAY_AGG(cv.voter_id ORDER BY cv.created_at, cv.voter_id) FILTER (WHERE NOT cv.remove),
					'{}'
				) AS keeper_ids,
				${CONFLICT_EXPR} AS conflict
			FROM report_cases c
			JOIN lyrics l ON l.id = c.lyrics_id
			LEFT JOIN report_case_votes cv ON cv.case_id = c.id
			WHERE (${where}) AND NOT (c.status = 'open' AND l.deleted_at IS NOT NULL)
			GROUP BY c.id, l.id
			ORDER BY c.opened_at ASC, c.id ASC`
	)
		.bind(...QUALIFYING_PARAMS, ...conflictParams(viewerId), ...params)
		.all<FlagRow>()
	return rows.results.map((r) => ({
		id: Number(r.id),
		source: r.source,
		lyricsId: Number(r.lyrics_id),
		videoId: r.video_id,
		song: r.song,
		artist: r.artist,
		...aiFlag(r.ai_generated),
		submitterId: r.submitter_id === null ? null : Number(r.submitter_id),
		openedAt: Number(r.opened_at),
		status: r.status,
		decidedAt: r.decided_at === null ? null : Number(r.decided_at),
		reports: r.reports.map((report) => ({
			id: Number(report.id),
			reason: report.reason,
			details: report.details,
			reporterId: Number(report.reporterId),
			createdAt: Number(report.createdAt),
		})),
		removerIds: r.remover_ids.map(Number),
		keeperIds: r.keeper_ids.map(Number),
		conflict: r.conflict,
		...(r.votes ? { votes: r.votes } : {}),
	}))
}

export async function listOpenFlags(env: Env, viewerId: number | null): Promise<OpenFlag[]> {
	const flags = await listFlags(env, viewerId, "c.status = 'open'", [])
	return flags.map(({ status: _status, decidedAt: _decidedAt, ...flag }) => flag)
}

export function listRecentFlags(env: Env, sinceSec: number): Promise<RecentFlag[]> {
	return listFlags(env, null, "c.source = 'reports' AND (c.status = 'open' OR c.decided_at >= ?)", [
		sinceSec,
	])
}
