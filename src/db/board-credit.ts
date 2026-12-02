import { COMMUNITY_KEY_ID, config } from "@/config"
import {
	AUTO_HIDE_PREDICATE_JOINED,
	COUNTED_VOTER_PREDICATE,
	COUNTED_VOTE_PREDICATE,
	NOW_EPOCH,
	VOTE_COUNTS_NOW,
	councilMember,
	hasStanding,
} from "@/db/predicates"
import type { Env } from "@/types"

const upvotedBeforeCredit = (lyric: string) => `${lyric}.id IN (
	SELECT v.lyrics_id FROM votes v
	JOIN users u ON u.id = v.user_id
	WHERE v.vote = 1 AND v.is_self_vote = 0
		AND v.created_at < ${config.board.creditFrom} AND COALESCE(v.counts_at, 0) < ${config.board.creditFrom}
		AND ${COUNTED_VOTER_PREDICATE} AND ${VOTE_COUNTS_NOW}
)`

export const confirmedLyric = (lyric: string) => `(${lyric}.committee_approved_at IS NOT NULL
	OR ${lyric}.standing_up > 0
	OR ${upvotedBeforeCredit(lyric)})`

export const unconfirmedCredit = (lyric: string, credit: string) =>
	`CASE WHEN ${credit} > 0 AND NOT ${confirmedLyric(lyric)} THEN ${credit} ELSE 0 END`

export const cappedCredit = (confirmed: string, unconfirmed: string) =>
	`(${confirmed} + LEAST(${unconfirmed}, ${config.board.unprovenCap}))`

export const joinedAfterCredit = (user: string) =>
	`CASE WHEN ${user}.created_at > ${config.board.creditFrom} THEN ${user}.created_at ELSE 0 END`

export interface SoleConfirmer {
	keyId: string
	curators: number
}

export async function findSoleConfirmers(env: Env): Promise<SoleConfirmer[]> {
	const { soleProofAlert, soleProofWindowSec } = config.board
	const rows = await env.DB.prepare(
		`SELECT u.key_id, COUNT(DISTINCT l.submitter_id)::int AS curators
		FROM lyrics l
		JOIN votes v ON v.lyrics_id = l.id AND v.vote = 1 AND v.is_self_vote = 0
		JOIN users u ON u.id = v.user_id
		WHERE l.deleted_at IS NULL AND l.submitter_id IS NOT NULL
			AND l.committee_approved_at IS NULL AND l.standing_up = 1 AND l.effective_score > 0
			AND NOT ${AUTO_HIDE_PREDICATE_JOINED}
			AND v.created_at > ${NOW_EPOCH} - ?
			AND ${hasStanding("u")} AND u.key_id <> ? AND NOT ${councilMember("u.id")}
			AND ${COUNTED_VOTE_PREDICATE}
			AND NOT ${upvotedBeforeCredit("l")}
		GROUP BY u.key_id
		HAVING COUNT(DISTINCT l.submitter_id) >= ?
		ORDER BY curators DESC, u.key_id`
	)
		.bind(soleProofWindowSec, COMMUNITY_KEY_ID, soleProofAlert)
		.all<{ key_id: string; curators: number }>()
	return rows.results.map((r) => ({ keyId: r.key_id, curators: Number(r.curators) }))
}
