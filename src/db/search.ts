import { config } from "@/config"
import { aiSong } from "@/db/ai-songs"
import { AUTO_HIDE_WITH_SUBMITTER, RANKING_EXPR_JOINED, videoServesExpr } from "@/db/predicates"
import type { Env, LyricsSearchResult } from "@/types"
import { normalizeIsrc } from "@/utils/isrc"
import { type SearchTerms, searchTerms } from "@/utils/search-terms"
import { isVideoId } from "@/utils/video-id"

const { strongMatch, albumWeight, partialMatchWeight, enoughWordMatches } = config.search

const COLUMNS = `
	l.id, l.video_id, l.song, l.artist, l.album, l.isrc, l.duration,
	l.format, l.language, l.sync_type, l.score, l.effective_score,
	l.vote_count, l.confidence, l.created_at, l.submitter_id,
	l.committee_approved_at, l.committee_approved_by,
	u.key_id AS submitter_key_id, u.reputation AS submitter_reputation,
	u.nickname AS submitter_nickname,
	${aiSong("l.video_id")} AS ai_generated,
	${RANKING_EXPR_JOINED} AS quality
`

const VISIBLE = `l.deleted_at IS NULL AND NOT ${AUTO_HIDE_WITH_SUBMITTER}`
const FROM = "FROM lyrics l LEFT JOIN users u ON u.id = l.submitter_id"
const TITLE_ARTIST = "(l.song_norm || ' ' || l.artist_norm)"

// Must stay identical to idx_lyrics_words in schema.sql, or Postgres scans the table.
const WORDS_VECTOR =
	"to_tsvector('simple', l.song_norm || ' ' || l.artist_norm || ' ' || COALESCE(l.album_norm, ''))"

const FIELD_SCORE = `GREATEST(
	similarity(l.song_norm, ?),
	similarity(l.artist_norm, ?),
	${albumWeight} * COALESCE(similarity(l.album_norm, ?), 0),
	similarity(${TITLE_ARTIST}, ?),
	${partialMatchWeight} * word_similarity(?, ${TITLE_ARTIST})
)::DOUBLE PRECISION`
const fieldScoreParams = (text: string) => [text, text, text, text, text]

// Shorter patterns hold no trigram, so the index cannot narrow them.
const MIN_SUBSTRING_LENGTH = 3

const BEST_FIRST = "bucket, ROUND(match_score::NUMERIC, 1) DESC, ai_generated, quality DESC, id"

type SearchRow = LyricsSearchResult & {
	bucket: number
	quality: number
	field_score?: number
	rank?: number | null
	in_order?: boolean | null
}

async function matchIdentifier(env: Env, query: string, limit: number): Promise<SearchRow[]> {
	const isrc = normalizeIsrc(query)
	if (!isrc && !isVideoId(query)) return []
	const { results } = await env.DB.prepare(
		`SELECT ${COLUMNS}, 1.0::DOUBLE PRECISION AS match_score, 1 AS tier, 0 AS bucket ${FROM}
		WHERE (${videoServesExpr("l.")} OR l.isrc = ?) AND ${VISIBLE}
		ORDER BY quality DESC, id LIMIT ?`
	)
		.bind(query, query, isrc, limit)
		.all<SearchRow>()
	return results
}

async function matchWords(env: Env, terms: SearchTerms, limit: number): Promise<SearchRow[]> {
	const { results } = await env.DB.prepare(
		`SELECT * FROM (
			SELECT ${COLUMNS}, GREATEST(${FIELD_SCORE}, ${strongMatch}) AS match_score, 2 AS tier, 1 AS bucket
			${FROM}
			WHERE ${WORDS_VECTOR} @@ to_tsquery('simple', ?) AND ${VISIBLE}
		) AS words
		ORDER BY ${BEST_FIRST} LIMIT ?`
	)
		.bind(...fieldScoreParams(terms.text), terms.prefixQuery, limit)
		.all<SearchRow>()
	return results
}

// One subquery per index: a single OR makes Postgres scan the whole table for long queries.
async function matchLoosely(
	env: Env,
	query: string,
	terms: SearchTerms,
	limit: number
): Promise<SearchRow[]> {
	const lookups = [
		`SELECT l.id FROM lyrics l WHERE ${TITLE_ARTIST} % ?`,
		"SELECT l.id FROM lyrics l WHERE l.song_norm % ?",
		"SELECT l.id FROM lyrics l WHERE l.artist_norm % ?",
		"SELECT l.id FROM lyrics l WHERE l.album_norm % ?",
		`SELECT l.id FROM lyrics l WHERE ? <% ${TITLE_ARTIST}`,
	]
	if (terms.text.length >= MIN_SUBSTRING_LENGTH) {
		lookups.push(`SELECT l.id FROM lyrics l WHERE ${TITLE_ARTIST} LIKE '%' || ? || '%'`)
	}
	const { results } = await env.DB.prepare(
		`WITH lyric_hits AS MATERIALIZED (
			SELECT l.id, ts_rank(l.lyrics_text_search, words)::DOUBLE PRECISION AS rank,
				l.lyrics_text_search @@ phrase AS in_order
			${FROM}, plainto_tsquery('simple', ?) AS words, phraseto_tsquery('simple', ?) AS phrase
			WHERE l.lyrics_text_search @@ words AND ${VISIBLE}
			ORDER BY l.lyrics_text_search @@ phrase DESC,
				ROUND(ts_rank(l.lyrics_text_search, words)::NUMERIC, 1) DESC,
				${aiSong("l.video_id")}, ${RANKING_EXPR_JOINED} DESC, l.id
			LIMIT ?
		)
		SELECT * FROM (
			SELECT *,
				CASE WHEN field_score >= ${strongMatch} OR rank IS NULL THEN field_score ELSE rank END AS match_score,
				CASE WHEN field_score >= ${strongMatch} OR rank IS NULL THEN 2 ELSE 3 END AS tier,
				CASE WHEN field_score >= ${strongMatch} THEN 1 WHEN in_order THEN 2 WHEN rank IS NOT NULL THEN 3 ELSE 4 END AS bucket
			FROM (
				SELECT ${COLUMNS}, ${FIELD_SCORE} AS field_score, lyric_hits.rank, lyric_hits.in_order
				${FROM} LEFT JOIN lyric_hits ON lyric_hits.id = l.id
				WHERE l.id = ANY(ARRAY(SELECT id FROM lyric_hits UNION ${lookups.join(" UNION ")})) AND ${VISIBLE}
				OFFSET 0
			) AS scored
		) AS loose
		ORDER BY ${BEST_FIRST} LIMIT ?`
	)
		.bind(
			query,
			query,
			limit,
			...fieldScoreParams(terms.text),
			...lookups.map(() => terms.text),
			limit
		)
		.all<SearchRow>()
	return results
}

function clipQuery(rawQuery: string): string {
	const query = rawQuery.trim()
	const { maxQueryLength } = config.search
	if (query.length <= maxQueryLength) return query
	// Lyric lines match whole words only, so a word cut in half would match nothing.
	return query.slice(0, maxQueryLength).replace(/\s+\S*$/, "")
}

export async function searchByQuery(
	env: Env,
	rawQuery: string,
	limit: number
): Promise<LyricsSearchResult[]> {
	const query = clipQuery(rawQuery)
	const terms = searchTerms(query)
	if (terms.text.length < config.search.minQueryLength) return []

	const found = await matchIdentifier(env, query, limit)
	found.push(...(await matchWords(env, terms, limit)))
	if (found.length < Math.min(limit, enoughWordMatches)) {
		found.push(...(await matchLoosely(env, query, terms, limit)))
	}

	const seen = new Set<number>()
	return found
		.filter((row) => !seen.has(row.id) && seen.add(row.id))
		.slice(0, limit)
		.map(({ bucket, quality, field_score, rank, in_order, ...row }) => row)
}
