import { getFulfillmentByLyricsId } from "@/db/fulfillments"
import { toResponse } from "@/routes/lyrics.transformers"
import { buildSealMarks, peopleIds, resolveActors } from "@/routes/marks"
import type { Env, LyricsResponse, LyricsRow } from "@/types"

/** A lyric as `GET /lyrics` serves it, without the caller's own fields (`userVote`, `variant`). */
export async function lyricResponse(env: Env, row: LyricsRow): Promise<LyricsResponse> {
	const [fulfilled, marks, actors] = await Promise.all([
		getFulfillmentByLyricsId(env, row.id),
		buildSealMarks(env, [row]),
		resolveActors(env, peopleIds([row])),
	])
	return toResponse(row, fulfilled, marks.get(row.id), actors)
}
