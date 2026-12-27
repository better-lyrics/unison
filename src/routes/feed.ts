import { config } from "@/config"
import { aiFlag } from "@/db/ai-songs"
import { getGlobalFeed, getPersonalizedFeed } from "@/db/feed"
import { parseFeedFilters } from "@/db/feed-filters"
import { userIdByKeyId } from "@/db/users"
import { getUserVotesForIds } from "@/db/votes"
import { buildSealMarks, resolveActors } from "@/routes/marks"
import type { Env, FeedItem, Mark, MarkActor } from "@/types"
import { readRateLimit } from "@/utils/read-rate-limit"
import { Elysia, t } from "elysia"

export function toFeedResponse(row: FeedItem, marks?: Mark[], submitter?: MarkActor) {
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
		createdAt: row.created_at,
		hidden: row.hidden ?? false,
		...(row.held_until == null ? {} : { heldUntil: Number(row.held_until) }),
		...aiFlag(row.ai_generated),
		marks: marks && marks.length > 0 ? marks : undefined,
		submitter: submitter ?? undefined,
	}
}

export const feedRoutes = (env: Env) =>
	new Elysia({ prefix: "/feed" })
		.decorate("env", env)
		.use(readRateLimit)
		.derive({ as: "scoped" }, async ({ headers, env }) => {
			const keyId = headers["x-key-id"]
			if (!keyId) return { feedUserId: null as number | null }

			return { feedUserId: await userIdByKeyId(env, keyId) }
		})
		.get(
			"/",
			async ({ query, env, feedUserId }) => {
				const limit = Math.min(
					Math.max(1, query.limit ? Number(query.limit) : config.feed.defaultLimit),
					config.feed.maxLimit
				)
				const parsedCursor = query.cursor ? Number(query.cursor) : 0
				const offset = Number.isFinite(parsedCursor) ? Math.floor(Math.max(0, parsedCursor)) : 0

				const filters = parseFeedFilters(query)

				const items =
					feedUserId && !filters.sealed
						? await getPersonalizedFeed(env, feedUserId, limit, offset, filters)
						: await getGlobalFeed(env, limit, offset, undefined, filters)

				const nextCursor = items.length === limit ? offset + items.length : undefined

				const votesMap = feedUserId
					? await getUserVotesForIds(
							env,
							items.map((i) => i.id),
							feedUserId
						)
					: null

				const marks = await buildSealMarks(env, items)
				const submitters = await resolveActors(
					env,
					items.map((i) => i.submitter_id)
				)

				return {
					success: true,
					data: items.map((item) => ({
						...toFeedResponse(
							item,
							marks.get(item.id),
							item.submitter_id != null ? submitters.get(item.submitter_id) : undefined
						),
						userVote: votesMap?.get(item.id) ?? null,
					})),
					nextCursor,
				}
			},
			{
				query: t.Object({
					limit: t.Optional(t.String()),
					cursor: t.Optional(t.String()),
					sort: t.Optional(t.String()),
					sortDir: t.Optional(t.String()),
					syncType: t.Optional(t.String()),
					format: t.Optional(t.String()),
					tier: t.Optional(t.String()),
					language: t.Optional(t.String()),
					sealed: t.Optional(t.String()),
				}),
			}
		)
