import { config } from "@/config"
import { AUTO_HIDE_PREDICATE, COUNTED_VOTE_PREDICATE } from "@/db/predicates"
import { closeOpenCaseForLyric, insertOpenCase, lockLyricCases } from "@/db/report-cases"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"

const log = new Logger("db")

const { minVotes, downvoteRatio } = config.moderation.autoHide

const COUNTED_SHARE_RULE = `COALESCE((
	SELECT COUNT(*) >= ${minVotes} AND COUNT(*) FILTER (WHERE v.vote = -1) >= ${downvoteRatio} * COUNT(*)
	FROM votes v JOIN users u ON u.id = v.user_id
	WHERE v.lyrics_id = lyrics.id AND ${COUNTED_VOTE_PREDICATE}
), FALSE)`

const STAYS_OPEN = `(lyrics.deleted_at IS NULL AND NOT ${AUTO_HIDE_PREDICATE}
	AND lyrics.id IN (SELECT lyrics_id FROM votes WHERE vote = -1) AND ${COUNTED_SHARE_RULE})`

const lastCountedDownvote = `(SELECT MAX(GREATEST(v.created_at, COALESCE(v.counts_at, 0))) FROM votes v JOIN users u ON u.id = v.user_id
	WHERE v.lyrics_id = lyrics.id AND v.vote = -1 AND v.is_self_vote = 0 AND ${COUNTED_VOTE_PREDICATE})`

const lastKept = `(SELECT MAX(k.decided_at) FROM report_cases k
	WHERE k.lyrics_id = lyrics.id AND k.source = 'votes' AND k.status = 'kept')`

const OPENS = `(${STAYS_OPEN}
	AND lyrics.standing_down < ${config.moderation.autoHide.minStandingDownvotes}
	AND COALESCE(${lastCountedDownvote} > ${lastKept}, TRUE))`

const HAS_OPEN_CASE = `EXISTS (SELECT 1 FROM report_cases o
	WHERE o.lyrics_id = lyrics.id AND o.source = 'votes' AND o.status = 'open')`

type VoteCaseChange = "opened" | "lapsed" | null

export async function syncVoteCase(env: Env, lyricsId: number): Promise<VoteCaseChange> {
	const change = await env.DB.transaction(async (tx: D1Compat): Promise<VoteCaseChange> => {
		await lockLyricCases(tx, lyricsId)
		const state = await tx
			.prepare(`SELECT ${OPENS} AS opens, ${STAYS_OPEN} AS stays FROM lyrics WHERE id = ?`)
			.bind(lyricsId)
			.first<{ opens: boolean; stays: boolean }>()
		if (state?.opens)
			return (await insertOpenCase(tx, lyricsId, "votes")) === null ? null : "opened"
		if (state?.stays) return null
		return (await closeOpenCaseForLyric(tx, lyricsId, "votes", "lapsed")) ? "lapsed" : null
	})
	if (change) log.warn(`vote case ${change}`, { lyricsId })
	return change
}

export async function syncVoteCases(env: Env): Promise<{ opened: number; lapsed: number }> {
	const due = await env.DB.prepare(
		`SELECT id FROM lyrics WHERE ${OPENS} AND NOT ${HAS_OPEN_CASE}
		UNION
		SELECT id FROM lyrics WHERE ${HAS_OPEN_CASE} AND NOT ${STAYS_OPEN}
		ORDER BY id`
	).all<{ id: number }>()
	const counts = { opened: 0, lapsed: 0 }
	for (const { id } of due.results) {
		const change = await syncVoteCase(env, Number(id))
		if (change) counts[change]++
	}
	return counts
}
