import { aiFlag } from "@/db/ai-songs"
import { editorsOf } from "@/routes/marks"
import type {
	Confidence,
	LyricsFulfillmentBadge,
	LyricsResponse,
	LyricsSearchResult,
	Mark,
	MarkActor,
	SubmitterInfo,
} from "@/types"
import { generatePetName } from "@/utils/petname"

function buildSubmitter(
	row: {
		submitter_key_id?: string | null
		submitter_reputation?: number | null
		submitter_nickname?: string | null
	},
	actor?: MarkActor
): SubmitterInfo | undefined {
	if (row.submitter_key_id == null || row.submitter_reputation == null) return undefined
	return {
		keyId: row.submitter_key_id,
		reputation: row.submitter_reputation,
		displayName: row.submitter_nickname ?? generatePetName(row.submitter_key_id),
		tier: actor?.tier ?? null,
		level: actor?.level ?? 1,
		levelProgress: actor?.levelProgress ?? 0,
		badgeCount: actor?.badgeCount ?? 0,
		topBadge: actor?.topBadge ?? null,
		featured: actor?.featured ?? [],
		avatarUrl: actor?.avatarUrl ?? null,
	}
}

export interface LyricsRowForResponse {
	id: number
	video_id: string
	song: string
	artist: string
	album: string | null
	isrc: string | null
	lyrics: string
	format: "ttml" | "lrc" | "plain"
	language: string | null
	sync_type: string
	score: number
	effective_score: number
	vote_count: number
	confidence: Confidence
	submitter_id?: number | null
	submitter_key_id?: string | null
	submitter_reputation?: number | null
	submitter_nickname?: string | null
	committee_approved_at?: number | null
	committee_approved_by?: number | null
	hidden?: boolean
	held_until?: number | null
	created_at?: number
	editor_ids?: number[] | null
	ai_generated?: boolean
}

export function toResponse(
	row: LyricsRowForResponse,
	fulfilled?: LyricsFulfillmentBadge | null,
	marks?: Mark[],
	actors: Map<number, MarkActor> = new Map()
): LyricsResponse {
	const submitterActor = row.submitter_id != null ? actors.get(row.submitter_id) : undefined
	const editors = editorsOf(row, actors)
	return {
		id: row.id,
		videoId: row.video_id,
		song: row.song,
		artist: row.artist,
		album: row.album || undefined,
		isrc: row.isrc || undefined,
		lyrics: row.lyrics,
		format: row.format,
		language: row.language || undefined,
		syncType: row.sync_type,
		score: row.score,
		effectiveScore: row.effective_score,
		voteCount: row.vote_count,
		confidence: row.confidence,
		hidden: row.hidden ?? false,
		...(row.held_until == null ? {} : { heldUntil: Number(row.held_until) }),
		...aiFlag(row.ai_generated),
		submitter: buildSubmitter(row, submitterActor),
		...(editors.length ? { editors } : {}),
		fulfilled: fulfilled ?? undefined,
		marks: marks && marks.length > 0 ? marks : undefined,
		...(row.created_at === undefined ? {} : { createdAt: row.created_at }),
	}
}

export function toSearchResponse(
	row: LyricsSearchResult,
	marks?: Mark[],
	submitterActor?: MarkActor
) {
	return {
		id: row.id,
		videoId: row.video_id,
		song: row.song,
		artist: row.artist,
		album: row.album || undefined,
		isrc: row.isrc || undefined,
		duration: row.duration,
		format: row.format,
		language: row.language || undefined,
		syncType: row.sync_type,
		score: row.score,
		effectiveScore: row.effective_score,
		voteCount: row.vote_count,
		confidence: row.confidence,
		matchScore: row.match_score,
		...aiFlag(row.ai_generated),
		submitter: buildSubmitter(row, submitterActor),
		marks: marks && marks.length > 0 ? marks : undefined,
	}
}
