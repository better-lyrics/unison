import { COMMUNITY_KEY_ID, config } from "@/config"
import { patchSql } from "@/utils/lyric-patch"
import { sameFamilySql } from "@/utils/strike-kinds"

export const NOW_EPOCH = "EXTRACT(EPOCH FROM NOW())::INTEGER"

const { multiplier } = config.voteIntegrity
const repeatStrikesInWindow = `SELECT submitter_id FROM vote_strikes
	WHERE repeat AND undone_at IS NULL AND detected_at > ${NOW_EPOCH} - ${multiplier.windowSec}`
const strikeMultiplierExpr = (prefix: string) => `CASE
	WHEN ${prefix}submitter_id IN (${repeatStrikesInWindow} GROUP BY submitter_id HAVING COUNT(*) >= 2)
		THEN ${multiplier.many}
	WHEN ${prefix}submitter_id IN (${repeatStrikesInWindow}) THEN ${multiplier.one}
	ELSE 1
END`

export const deboost = (expr: string, prefix: string) =>
	`(${expr} - ABS(${expr}) * (1 - ${strikeMultiplierExpr(prefix)}))`

const { syncTypeBoost } = config.ranking
const buildRankingExpr = (prefix: string, committeeBonus = false) => {
	const syncTypeBoostExpr = `CASE ${prefix}sync_type
		WHEN 'richsync' THEN ${syncTypeBoost.richsync}
		WHEN 'linesync' THEN ${syncTypeBoost.linesync}
		ELSE ${syncTypeBoost.plain}
	END`
	const committeeBonusExpr = committeeBonus
		? ` + CASE WHEN ${prefix}committee_approved_at IS NOT NULL THEN ${config.gamification.boost.rankingBonus} ELSE 0 END`
		: ""
	return deboost(
		`(
		(${prefix}effective_score * LN(${prefix}vote_count + ${config.ranking.confidenceBase})
		+ ${config.ranking.recencyWeight} / (1.0 + (EXTRACT(EPOCH FROM NOW())::INTEGER - ${prefix}created_at) / 86400.0)${committeeBonusExpr})
		* ${syncTypeBoostExpr}
	)`,
		prefix
	)
}

export const RANKING_EXPR = buildRankingExpr("")
// Committee bonus applies only to canonical-variant selection of a known video, not song/artist search.
export const RANKING_EXPR_JOINED = buildRankingExpr("l.")
export const RANKING_EXPR_VARIANT = buildRankingExpr("l.", true)

const { autoHide } = config.moderation

// Entering a hide also needs standing downvoters, which syncVoteHiddenSince checks.
export const VOTE_HIDE_COUNT_RULE = `(
	vote_count >= ${autoHide.minVotes}
	AND downvotes >= ${autoHide.downvoteRatio} * vote_count
	AND effective_score < ${autoHide.maxEffectiveScore}
)`

const buildVoteHidePredicate = (prefix: string) =>
	`(${prefix}vote_hidden_since IS NOT NULL OR ${prefix}council_hidden_at IS NOT NULL)`

export const HIDE_PENALTY_PREDICATE = `(deleted_at IS NULL AND (
	COALESCE(vote_hidden_since <= ${NOW_EPOCH} - ${autoHide.penaltyAfterSec}, FALSE)
	OR council_hidden_at IS NOT NULL
))`

// Uncorrelated IN so Postgres hashes the banned set once per query; COALESCE keeps a NULL user visible.
export const bannedUserPredicate = (userIdColumn: string) =>
	`COALESCE(${userIdColumn} IN (SELECT id FROM users WHERE banned_at IS NOT NULL), FALSE)`

export const editorsSql = (lyric: string) => `SELECT r.author_id, MAX(r.created_at) AS last_at
	FROM lyric_revisions r
	WHERE r.lyrics_id = ${lyric}.id AND r.status IN ('live', 'past')
		AND r.author_id IS NOT NULL AND r.author_id IS DISTINCT FROM ${lyric}.submitter_id
		AND NOT ${bannedUserPredicate("r.author_id")}
	GROUP BY r.author_id`

export const bannedSuggestionSql = (revision: string, lyric: string) =>
	`(${revision}.status NOT IN ('live', 'past') AND ${patchSql(revision, lyric)}
		AND ${bannedUserPredicate(`${revision}.author_id`)})`

const buildBannedSubmitterPredicate = (prefix: string) =>
	bannedUserPredicate(`${prefix}submitter_id`)

const { holdSec } = config.freshKey

export const councilMember = (userId: string) =>
	`${userId} IN (SELECT user_id FROM committee_members)`

export const freshKeyExempt = (user: string) =>
	`(${user}.key_id = '${COMMUNITY_KEY_ID}' OR ${councilMember(`${user}.id`)})`

export const voteBudgetExempt = (user: string) => councilMember(`${user}.id`)

export const probationEndsAt = (user: string) =>
	`CASE WHEN ${user}.standing_at >= ${config.standing.probationFrom} THEN ${user}.standing_at + ${config.standing.probationSec} END`

const settledStanding = (user: string) =>
	`(${user}.standing_at IS NOT NULL AND COALESCE(${probationEndsAt(user)} <= ${NOW_EPOCH}, TRUE))`

export const holdsStanding = (user: string) =>
	`(${user}.standing_at IS NOT NULL OR ${councilMember(`${user}.id`)})`

export const hasStanding = (user: string) =>
	`(${settledStanding(user)} OR ${councilMember(`${user}.id`)})`

export const exemptFromAutoAction = (user: string) =>
	`(${settledStanding(user)} OR ${freshKeyExempt(user)})`

export const freshKeyEndsAt = (user: string) => `(${user}.created_at + ${holdSec})`

export const freshKeyEndedBetween = (user: string, from: string, to: string) =>
	`(${user}.created_at > ${from} - ${holdSec} AND ${user}.created_at <= ${to} - ${holdSec})`

export const releasedWithin = (prefix: string, user: string, windowSec: number) =>
	`(${prefix}created_at < ${freshKeyEndsAt(user)}
		AND ${freshKeyEndedBetween(user, `${NOW_EPOCH} - ${windowSec}`, NOW_EPOCH)})`

export const recentlyReleased = (prefix: string, user: string) =>
	releasedWithin(prefix, user, config.freshKey.releaseLookbackSec)

const freshKeyPredicate = (user: string) =>
	`(${user}.created_at > ${NOW_EPOCH} - ${holdSec} AND NOT ${freshKeyExempt(user)})`

export const autoActionable = (user: string) =>
	`(${freshKeyPredicate(user)} AND NOT ${exemptFromAutoAction(user)} AND ${user}.auto_action_cleared_at IS NULL)`

export const freshKeyUntil = (user: string) =>
	`CASE WHEN ${freshKeyPredicate(user)} THEN ${freshKeyEndsAt(user)} END`

// A lyric under a day old is the only kind a fresh key can own, so the key set is built only for those.
const youngLyric = (prefix: string) => `${prefix}created_at > ${NOW_EPOCH} - ${holdSec}`

const buildFreshSubmitterPredicate = (prefix: string) =>
	`(${youngLyric(prefix)} AND COALESCE(${prefix}submitter_id IN (SELECT fk.id FROM users fk WHERE ${freshKeyPredicate("fk")}), FALSE))`

export const heldBySubmitter = (prefix: string, user: string) =>
	`COALESCE(${youngLyric(prefix)} AND ${freshKeyPredicate(user)}, FALSE)`

export const heldUntil = (prefix: string, user: string) =>
	`CASE WHEN ${youngLyric(prefix)} THEN ${freshKeyUntil(user)} END`

export const heldUntilOf = (prefix: string) =>
	`(SELECT ${heldUntil(prefix, "hu")} FROM users hu WHERE hu.id = ${prefix}submitter_id)`

export const COUNTED_VOTER_PREDICATE = "(u.banned_at IS NULL AND u.votes_discounted_at IS NULL)"

const songTitleKey = (l: string) => `CASE
	WHEN ${l}.artist_norm <> '' AND right(${l}.song_norm, length(${l}.artist_norm) + 1) = ' ' || ${l}.artist_norm
		THEN left(${l}.song_norm, length(${l}.song_norm) - length(${l}.artist_norm) - 1)
	ELSE ${l}.song_norm
END`

export const songIdentity = (l: string) => `CASE
	WHEN ${l}.artist_norm <> '' AND ${songTitleKey(l)} <> '' THEN ${l}.artist_norm || '|' || ${songTitleKey(l)}
END`

// Every lyric serves its home video through lyrics_video_ids, so a bridge of one also covers a shared video.
const bridgedExpr = (own: string, target: string) => `EXISTS (
	SELECT 1 FROM lyrics_video_ids ov
	JOIN lyrics_video_ids b1 ON b1.video_id = ov.video_id
	JOIN lyrics b ON b.id = b1.lyrics_id AND b.deleted_at IS NULL
	JOIN lyrics_video_ids b2 ON b2.lyrics_id = b.id
	JOIN lyrics_video_ids tv ON tv.lyrics_id = ${target}.id AND tv.video_id = b2.video_id
	WHERE ov.lyrics_id = ${own}.id
)`

export const RIVAL_DOWNVOTE_EXPR = `(v.vote = -1 AND EXISTS (
	SELECT 1 FROM lyrics rv_t
	JOIN lyrics rv_own ON rv_own.submitter_id = v.user_id AND rv_own.deleted_at IS NULL
		AND rv_own.id <> rv_t.id
	WHERE rv_t.id = v.lyrics_id AND rv_t.submitter_id IS DISTINCT FROM v.user_id
		AND (
			${songIdentity("rv_own")} = ${songIdentity("rv_t")}
			OR ${bridgedExpr("rv_own", "rv_t")}
		)
))`

export const VOTE_COUNTS_NOW = `(v.counts_at IS NULL OR v.counts_at <= ${NOW_EPOCH})`

export const countedFrom = (v: string) =>
	`GREATEST(${v}.first_cast_at, COALESCE(${v}.counts_at, 0))`

export const COUNTED_VOTE_PREDICATE = `(${COUNTED_VOTER_PREDICATE} AND ${VOTE_COUNTS_NOW} AND NOT ${RIVAL_DOWNVOTE_EXPR})`

const scoresCountedVote = () =>
	`(v.vote = 1 OR ${hasStanding("u")} OR v.created_at < ${config.standing.scoredVotesFrom})`

export const scoredVotePredicate = () => `(${COUNTED_VOTE_PREDICATE} AND ${scoresCountedVote()})`

/** The user owns a live Unison lyric serving the video, so burying the providers beside it pays. */
export const ownsLiveLyricFor = (userIdExpr: string, videoIdExpr: string) => `EXISTS (
	SELECT 1 FROM lyrics rv_own
	WHERE rv_own.submitter_id = ${userIdExpr} AND rv_own.deleted_at IS NULL
		AND ${videoServesExpr("rv_own.", videoIdExpr)}
)`

export const providerRivalDownvote = (videoIdExpr: string) =>
	`(v.vote = -1 AND ${ownsLiveLyricFor("v.user_id", videoIdExpr)})`

/**
 * scoredVotePredicate for provider_votes `v` joined to users `u`, on an entry for `videoIdExpr`.
 * Provider votes have no pre-standing history to grandfather, so a downvote always needs standing.
 */
export const providerScoredVotePredicate = (videoIdExpr: string) =>
	`(${COUNTED_VOTER_PREDICATE} AND ${VOTE_COUNTS_NOW} AND NOT ${providerRivalDownvote(videoIdExpr)}
		AND (v.vote = 1 OR ${hasStanding("u")}))`

export const voteHideKeepRule = () => `COALESCE((
	SELECT COUNT(*) >= 2 AND COUNT(*) FILTER (WHERE v.vote = -1) >= ${autoHide.downvoteRatio} * COUNT(*)
	FROM votes v
	JOIN users u ON u.id = v.user_id
	WHERE v.lyrics_id = lyrics.id AND v.is_self_vote = 0 AND ${scoredVotePredicate()}
), FALSE)`

const { loyalMinVotes, devotedShare } = config.voteIntegrity
const loyalVoterExpr = `(
	SELECT COUNT(*) FILTER (WHERE ol.submitter_id = l.submitter_id) >= ${loyalMinVotes}
		AND COUNT(*) FILTER (WHERE ol.submitter_id = l.submitter_id) >= ${devotedShare} * COUNT(*)
	FROM votes ov
	JOIN lyrics ol ON ol.id = ov.lyrics_id
	WHERE ov.user_id = v.user_id AND ov.vote = 1 AND ov.is_self_vote = 0
)`

export const LOYAL_ONLY_EXPR_JOINED = `COALESCE((
	SELECT bool_and(${loyalVoterExpr})
	FROM votes v
	JOIN users u ON u.id = v.user_id
	WHERE v.lyrics_id = l.id AND v.vote = 1 AND v.is_self_vote = 0 AND ${COUNTED_VOTER_PREDICATE}
		AND ${VOTE_COUNTS_NOW}
), FALSE)`

export const BANNED_SUBMITTER_PREDICATE = buildBannedSubmitterPredicate("")
export const BANNED_SUBMITTER_PREDICATE_JOINED = buildBannedSubmitterPredicate("l.")

export const FRESH_SUBMITTER_PREDICATE = buildFreshSubmitterPredicate("")
export const FRESH_SUBMITTER_PREDICATE_JOINED = buildFreshSubmitterPredicate("l.")

const buildReportHidePredicate = (prefix: string) =>
	`${prefix}id IN (SELECT lyrics_id FROM report_cases WHERE status = 'open' AND source = 'reports')`

export const REPORT_HIDE_PREDICATE = buildReportHidePredicate("")

export const VOTE_HIDE_PREDICATE = buildVoteHidePredicate("")

const buildModeratedPredicate = (prefix: string) =>
	`(${buildVoteHidePredicate(prefix)} OR ${buildReportHidePredicate(prefix)})`

export const MODERATED_PREDICATE_JOINED = buildModeratedPredicate("l.")

const buildOwnerHidePredicate = (prefix: string) =>
	`(${buildModeratedPredicate(prefix)} OR ${buildBannedSubmitterPredicate(prefix)})`

export const OWNER_HIDE_PREDICATE = buildOwnerHidePredicate("")
export const OWNER_HIDE_PREDICATE_JOINED = buildOwnerHidePredicate("l.")

const buildAutoHidePredicate = (prefix: string) =>
	`(${buildOwnerHidePredicate(prefix)} OR ${buildFreshSubmitterPredicate(prefix)})`

export const AUTO_HIDE_PREDICATE = buildAutoHidePredicate("")
export const AUTO_HIDE_PREDICATE_JOINED = buildAutoHidePredicate("l.")

export const AUTO_HIDE_WITH_SUBMITTER = `(${OWNER_HIDE_PREDICATE_JOINED} OR ${heldBySubmitter("l.", "u")})`

export const ownedOrPublic = (viewer: string) =>
	`(l.submitter_id = ${viewer} OR NOT (${BANNED_SUBMITTER_PREDICATE_JOINED} OR ${heldBySubmitter("l.", "u")}))`

export const readableBy = (viewer: string) =>
	`(${ownedOrPublic(viewer)} OR ${councilMember(viewer)})`

export const UNDECIDED_LYRIC_JOINED = `l.deleted_at IS NULL
	AND l.committee_approved_at IS NULL
	AND NOT EXISTS (SELECT 1 FROM rejections rj WHERE rj.lyrics_id = l.id AND rj.revoked_at IS NULL)`

// One IN over a UNION ALL (not `video_id = v OR id IN (...)`) so both branches stay index scans.
export const videoServesExpr = (prefix = "", value = "?") =>
	`${prefix}id IN (SELECT home.id FROM lyrics home WHERE home.video_id = ${value} UNION ALL SELECT link.lyrics_id FROM lyrics_video_ids link WHERE link.video_id = ${value})`

// `%` lets the trigram indexes find candidates; the similarity checks keep the exact cutoff.
// `%` reads pg_trgm.similarity_threshold, so callers must set it to `threshold` first.
export const fuzzyMatch = (normalized: string, threshold: number) => ({
	sql: `(song_norm % ? OR artist_norm % ? OR album_norm % ? OR (song_norm || ' ' || artist_norm) % ?)
				AND (similarity(song_norm, ?) > ?
					OR similarity(artist_norm, ?) > ?
					OR (album_norm IS NOT NULL AND similarity(album_norm, ?) > ?)
					OR similarity(song_norm || ' ' || artist_norm, ?) > ?)`,
	params: [
		normalized,
		normalized,
		normalized,
		normalized,
		normalized,
		threshold,
		normalized,
		threshold,
		normalized,
		threshold,
		normalized,
		threshold,
	],
})

const servableSyncedVariant = `l.sync_type IN ('linesync', 'richsync')
		AND l.deleted_at IS NULL
		AND NOT ${AUTO_HIDE_PREDICATE_JOINED}`

const servesByPrimaryVideo = (videoIdExpr: string) => `EXISTS (
	SELECT 1 FROM lyrics l
	WHERE l.video_id = ${videoIdExpr}
		AND ${servableSyncedVariant}
)`

const servesByLinkedVideo = (videoIdExpr: string) => `EXISTS (
	SELECT 1 FROM lyrics l
	JOIN lyrics_video_ids lvi ON lvi.lyrics_id = l.id
	WHERE lvi.video_id = ${videoIdExpr}
		AND ${servableSyncedVariant}
)`

// Split branches (not `video_id = v OR id IN (subquery)`) so a correlated (NOT) EXISTS stays an
// indexed anti-join instead of collapsing into a per-row sequential scan.
export const servableSyncedVariantServes = (videoIdExpr: string) =>
	`(${servesByPrimaryVideo(videoIdExpr)} OR ${servesByLinkedVideo(videoIdExpr)})`

export const noServableSyncedVariantServes = (videoIdExpr: string) =>
	`(NOT ${servesByPrimaryVideo(videoIdExpr)} AND NOT ${servesByLinkedVideo(videoIdExpr)})`

const { primarySlot } = config.ranking

export const PROVEN_EXPR_JOINED = `(
	(l.standing_up >= ${primarySlot.minStandingUpvotes} AND l.effective_score > 0)
	OR l.committee_approved_at IS NOT NULL
)`

export const inConsensus = (prefix = "") =>
	`(ABS(${prefix}effective_score) > 0.5 AND ${prefix}vote_count >= ${config.reputation.minVotesForConfidence})`

export const CLAIMABLE_HOLD = `u.banned_at IS NULL
	AND NOT EXISTS (SELECT 1 FROM vote_strike_holds r WHERE r.user_id = u.id AND r.released
		AND ${sameFamilySql("r.strike_id", "h.strike_id")})
	AND NOT ${exemptFromAutoAction("u")}`

const SUPPORTER_LEVELS = config.supporters.badgeLevels
	.map((l) => `'${l.replaceAll("'", "''")}'`)
	.join(", ")

export const SUPPORTER_LEVEL_PREDICATE = `s.level_name IN (${SUPPORTER_LEVELS})`

export const SUPPORTER_ACTIVE_PREDICATE = `(${SUPPORTER_LEVEL_PREDICATE} AND s.status <> 'paused' AND s.current_period_end > ${NOW_EPOCH})`
