import { config } from "@/config"
import { type OpinionStance, setOpinion } from "@/db/applicant-opinions"
import { liftSourceBans, listSourceBans } from "@/db/bans"
import { addCommittee, isCommittee, isCouncilAdmin, removeCommittee } from "@/db/committee"
import { listCouncilApplicants } from "@/db/council-applicants"
import {
	type BookmarkItemType,
	createBookmark,
	releaseBookmark,
	toBookmarkView,
} from "@/db/council-bookmarks"
import { listCouncilEdits } from "@/db/council-edits"
import {
	type CouncilEventKind,
	FLAG_DECISION_KINDS,
	STRIKE_EVENT_KINDS,
	listCouncilEvents,
	parseEventsCursor,
} from "@/db/council-events"
import { listCouncilFlags } from "@/db/council-flags"
import { listCouncilMetadata } from "@/db/council-metadata"
import { loadPersonDecor } from "@/db/council-person"
import { listCouncilQueue, listSealableForVideo } from "@/db/council-queue"
import { getCouncilOverview, getCouncilRoster } from "@/db/council-stats"
import { getSessionById, recordDecision } from "@/db/exam"
import { evictFeedCaches } from "@/db/feed"
import { castFlagVote } from "@/db/flags"
import { invalidateCacheForLyric } from "@/db/lyrics"
import { castVote, createProposal } from "@/db/metadata-proposals"
import { getOrCreateUser, getUserByKeyId } from "@/db/users"
import { Logger } from "@/infra/logger"
import { banHeldVoters, undoVoteStrike } from "@/jobs/vote-integrity"
import type { Env } from "@/types"
import { allowCouncilWrite, parseCouncilNote } from "@/utils/council-input"
import { eitherAuth } from "@/utils/either-auth"
import { ErrorCode, buildError } from "@/utils/errors"
import { parseMetadataProposal } from "@/utils/metadata-input"
import { isVideoId } from "@/utils/video-id"
import { Elysia, t } from "elysia"
import { flagVoteError, settleFlagVote } from "./flag-vote"

function parseBookmarkBody(
	body: Record<string, unknown>
): { itemType: BookmarkItemType; itemId: number } | null {
	const { itemType, itemId } = body
	if (itemType !== "seal" && itemType !== "edit") return null
	if (typeof itemId !== "number" || !Number.isInteger(itemId) || itemId <= 0) return null
	return { itemType, itemId }
}

const isUtcDay = (raw: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(raw)

function parseId(raw: string): number | null {
	const id = Number(raw)
	return Number.isInteger(id) && id > 0 ? id : null
}

const EVENT_GROUPS: Record<string, CouncilEventKind[]> = {
	seals: ["seal", "unseal"],
	rejections: ["reject", "unreject"],
	edits: ["edit_approve", "edit_reject", "metadata_propose", "metadata_approve", "metadata_reject"],
	membership: ["member_add", "member_remove", "applicant_approve", "applicant_reject"],
	flags: FLAG_DECISION_KINDS,
	strikes: [...STRIKE_EVENT_KINDS, "vote_strike_undo", "vote_held_ban"],
}

function parseOpinionBody(
	body: Record<string, unknown>
): { stance: OpinionStance | null; note: string | null } | null {
	const { stance } = body
	if (stance !== null && stance !== "support" && stance !== "object") return null
	const note = parseCouncilNote(body)
	if (!note.ok) return null
	return { stance, note: stance === null ? null : note.note }
}

const METADATA_UNCHANGED_HINT =
	"These match the current title, artist and album. Change one of them first."
const METADATA_DECIDED_HINT = "This proposal already passed or was rejected. Refresh the dashboard."

const log = new Logger("council")

const notAdmin = () => buildError(ErrorCode.NOT_COUNCIL_ADMIN)

export const councilRoutes = (env: Env) =>
	new Elysia({ prefix: "/committee" })
		.decorate("env", env)
		.use(eitherAuth)
		.resolve(async ({ env, userId, status }) => {
			if (!(await isCommittee(env, userId))) {
				return status(403, buildError(ErrorCode.NOT_COMMITTEE))
			}
			return { councilAdmin: await isCouncilAdmin(env, userId) }
		})
		.get("/queue", async ({ env }) => ({ success: true, data: await listCouncilQueue(env) }))
		.get(
			"/queue/video/:videoId",
			async ({ env, params, status }) => {
				if (!isVideoId(params.videoId)) return status(400, buildError(ErrorCode.INVALID_ID))
				return { success: true, data: await listSealableForVideo(env, params.videoId) }
			},
			{ params: t.Object({ videoId: t.String({ maxLength: 32 }) }) }
		)
		.get("/edits", async ({ env }) => ({ success: true, data: await listCouncilEdits(env) }))
		.get("/metadata", async ({ env }) => ({ success: true, data: await listCouncilMetadata(env) }))
		.post("/metadata", async ({ env, userId, keyId, body, status }) => {
			const input = parseMetadataProposal(body)
			if (!input) return status(400, buildError(ErrorCode.INVALID_PAYLOAD))
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			const result = await createProposal(env, userId, input)
			if (result.ok) return { success: true, data: { id: result.id } }
			switch (result.reason) {
				case "not_committee":
					return status(403, buildError(ErrorCode.NOT_COMMITTEE))
				case "not_found":
					return status(404, buildError(ErrorCode.NOT_FOUND))
				case "no_changes":
					return status(409, buildError(ErrorCode.NO_CHANGES, { hint: METADATA_UNCHANGED_HINT }))
				case "open":
					return status(409, buildError(ErrorCode.PROPOSAL_OPEN))
			}
		})
		.post("/metadata/:id/vote", async ({ env, userId, keyId, params, body, status }) => {
			const id = parseId(params.id)
			if (id === null) return status(400, buildError(ErrorCode.INVALID_ID))
			const { approve } = body
			const note = parseCouncilNote(body)
			if (typeof approve !== "boolean" || !note.ok)
				return status(400, buildError(ErrorCode.INVALID_PAYLOAD))
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			const result = await castVote(env, id, userId, approve, note.note)
			if (!result.ok) {
				if (result.reason === "not_committee")
					return status(403, buildError(ErrorCode.NOT_COMMITTEE))
				if (result.reason === "not_found") return status(404, buildError(ErrorCode.NOT_FOUND))
				return status(409, buildError(ErrorCode.ALREADY_DECIDED, { hint: METADATA_DECIDED_HINT }))
			}
			if (result.status === "passed") {
				env.LOOKUP_PURGE?.enqueue(result.lyricIds)
				await Promise.all(result.lyricIds.map((lyricsId) => invalidateCacheForLyric(env, lyricsId)))
				await evictFeedCaches(env)
			}
			return {
				success: true,
				data:
					result.status === "open"
						? { status: result.status, approvals: result.approvals }
						: { status: result.status },
			}
		})
		.get("/flags", async ({ env, userId }) => ({
			success: true,
			data: await listCouncilFlags(env, userId),
		}))
		.post("/flags/:id/vote", async ({ env, userId, keyId, params, body, status }) => {
			const id = parseId(params.id)
			if (id === null) return status(400, buildError(ErrorCode.INVALID_ID))
			const { remove } = body
			const note = parseCouncilNote(body)
			if (typeof remove !== "boolean" || !note.ok)
				return status(400, buildError(ErrorCode.INVALID_PAYLOAD))
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			const result = await castFlagVote(env, id, userId, remove, note.note, "web")
			if (!result.ok) {
				const failure = flagVoteError(result.reason)
				return status(failure.status, failure.body)
			}
			return { success: true, data: await settleFlagVote(env, result) }
		})
		.post("/bookmarks", async ({ env, userId, keyId, body, status }) => {
			const input = parseBookmarkBody(body)
			if (!input) return status(400, buildError(ErrorCode.INVALID_PAYLOAD))
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			const result = await createBookmark(env, userId, input.itemType, input.itemId, "web")
			if (result.ok) {
				const { itemType, itemId, lyricsId } = result.bookmark
				const decor = await loadPersonDecor(env, [result.bookmark.holder])
				return {
					success: true,
					data: { ...toBookmarkView(result.bookmark, decor), itemType, itemId, lyricsId },
				}
			}
			switch (result.reason) {
				case "held":
					return status(
						409,
						buildError(ErrorCode.BOOKMARK_HELD, {
							hint: `${result.heldBy.holder.displayName} bookmarked this item. It returns to the open queue when they decide, release it, or the bookmark expires.`,
						})
					)
				case "cap":
					return status(409, buildError(ErrorCode.BOOKMARK_CAP))
				case "item_not_found":
					return status(404, buildError(ErrorCode.NOT_FOUND))
				case "not_committee":
					return status(403, buildError(ErrorCode.NOT_COMMITTEE))
			}
		})
		.delete("/bookmarks/:id", async ({ env, userId, keyId, params, status }) => {
			const id = parseId(params.id)
			if (id === null) return status(400, buildError(ErrorCode.INVALID_ID))
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			const result = await releaseBookmark(env, userId, id, "web")
			if (result.ok) return { success: true }
			return result.reason === "forbidden"
				? status(
						403,
						buildError(ErrorCode.NOT_OWNER, {
							error: "Not your bookmark",
							hint: "You can only release a bookmark you placed.",
						})
					)
				: status(404, buildError(ErrorCode.NOT_FOUND))
		})
		.get(
			"/events",
			async ({ env, query, status }) => {
				const kinds =
					query.kind === undefined
						? undefined
						: Object.hasOwn(EVENT_GROUPS, query.kind)
							? EVENT_GROUPS[query.kind]
							: null
				if (kinds === null) return status(400, buildError(ErrorCode.INVALID_PAYLOAD))
				const lyricsId = query.lyric === undefined ? undefined : parseId(query.lyric)
				if (lyricsId === null) return status(400, buildError(ErrorCode.INVALID_ID))
				const cursor = query.cursor === undefined ? undefined : parseEventsCursor(query.cursor)
				if (cursor === null) return status(400, buildError(ErrorCode.INVALID_PAYLOAD))
				const limit = Math.min(
					config.council.eventsPageSize,
					Math.max(1, Number(query.limit) || config.council.eventsPageSize)
				)
				const page = await listCouncilEvents(env, {
					kinds,
					actorKeyId: query.actor,
					lyricsId,
					includeBookmarks: query.includeBookmarks === "1",
					cursor,
					limit,
				})
				return { success: true, data: page }
			},
			{
				query: t.Object({
					kind: t.Optional(t.String()),
					actor: t.Optional(t.String({ maxLength: 128 })),
					lyric: t.Optional(t.String()),
					includeBookmarks: t.Optional(t.String()),
					cursor: t.Optional(t.String({ maxLength: 64 })),
					limit: t.Optional(t.String()),
				}),
			}
		)
		.get(
			"/overview",
			async ({ env, userId, query }) => ({
				success: true,
				data: await getCouncilOverview(env, {
					meId: userId,
					scope: query.scope === "me" ? "me" : "council",
				}),
			}),
			{ query: t.Object({ scope: t.Optional(t.String()) }) }
		)
		.get("/members", async ({ env, userId }) => ({
			success: true,
			data: await getCouncilRoster(env, { meId: userId }),
		}))
		.post("/members", async ({ env, userId, keyId, councilAdmin, body, status }) => {
			if (!councilAdmin) return status(403, notAdmin())
			if (typeof body.keyId !== "string" || body.keyId.length === 0) {
				return status(400, buildError(ErrorCode.INVALID_PAYLOAD))
			}
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			const member = await getUserByKeyId(env, body.keyId)
			if (!member) return status(404, buildError(ErrorCode.NOT_FOUND))
			const released = await addCommittee(env, member.id, { actorId: userId, source: "web" })
			env.LOOKUP_PURGE?.enqueue(released)
			return { success: true, data: { keyId: body.keyId } }
		})
		.delete("/members/:keyId", async ({ env, userId, keyId, councilAdmin, params, status }) => {
			if (!councilAdmin) return status(403, notAdmin())
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			const member = await getUserByKeyId(env, params.keyId)
			if (!member) return status(404, buildError(ErrorCode.NOT_FOUND))
			if (member.id === userId || (await isCouncilAdmin(env, member.id))) {
				return status(403, buildError(ErrorCode.PROTECTED_MEMBER))
			}
			await removeCommittee(env, member.id, { actorId: userId, source: "web" })
			return { success: true }
		})
		.get(
			"/applicants",
			async ({ env, userId, query }) => ({
				success: true,
				data: await listCouncilApplicants(env, {
					meId: userId,
					includeBelowCutoff: query.includeBelowCutoff === "1",
				}),
			}),
			{ query: t.Object({ includeBelowCutoff: t.Optional(t.String()) }) }
		)
		.put("/applicants/:id/opinion", async ({ env, userId, keyId, params, body, status }) => {
			const id = parseId(params.id)
			if (id === null) return status(400, buildError(ErrorCode.INVALID_ID))
			const input = parseOpinionBody(body)
			if (!input) return status(400, buildError(ErrorCode.INVALID_OPINION))
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			if (!(await setOpinion(env, id, userId, input.stance, input.note))) {
				return status(404, buildError(ErrorCode.EXAM_SESSION_NOT_FOUND))
			}
			return { success: true }
		})
		.post(
			"/applicants/:id/decision",
			async ({ env, userId, keyId, councilAdmin, params, body, status }) => {
				if (!councilAdmin) return status(403, notAdmin())
				const id = parseId(params.id)
				if (id === null) return status(400, buildError(ErrorCode.INVALID_ID))
				const decision = body.decision
				if (decision !== "approve" && decision !== "reject") {
					return status(400, buildError(ErrorCode.INVALID_PAYLOAD))
				}
				if (!(await allowCouncilWrite(env, keyId)))
					return status(429, buildError(ErrorCode.RATE_LIMITED))
				const session = await getSessionById(env, id)
				const released =
					session !== null &&
					(await env.DB.transaction(async (tx) => {
						const txEnv = { ...env, DB: tx }
						if (!(await recordDecision(txEnv, id, decision, { source: "web", userId })))
							return false
						if (decision === "approve") {
							const applicant = await getOrCreateUser(txEnv, session.keyId)
							return addCommittee(txEnv, applicant.id, { actorId: userId, source: "web" })
						}
						return []
					}))
				if (!released) return status(404, buildError(ErrorCode.EXAM_SESSION_NOT_FOUND))
				env.LOOKUP_PURGE?.enqueue(released)
				return { success: true }
			}
		)
		.post("/strikes/:id/undo", async ({ env, userId, keyId, councilAdmin, params, status }) => {
			if (!councilAdmin) return status(403, notAdmin())
			const id = parseId(params.id)
			if (id === null) return status(400, buildError(ErrorCode.INVALID_ID))
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			switch (await undoVoteStrike(env, id, userId)) {
				case "undone":
					return { success: true }
				case "not_found":
					return status(404, buildError(ErrorCode.NOT_FOUND))
				case "already_undone":
					return status(409, buildError(ErrorCode.STRIKE_ALREADY_UNDONE))
			}
		})
		.get("/auto-actions", async ({ env }) => ({
			success: true,
			data: { groups: await listSourceBans(env, "edge") },
		}))
		.post("/auto-actions/:day/lift", async ({ env, keyId, councilAdmin, params, status }) => {
			if (!councilAdmin) return status(403, notAdmin())
			if (!isUtcDay(params.day)) return status(400, buildError(ErrorCode.INVALID_ID))
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			const lifted = await liftSourceBans(env, "edge", params.day)
			if (lifted === 0) return status(404, buildError(ErrorCode.NOT_FOUND))
			log.info("auto actions lifted", { day: params.day, lifted, by: keyId })
			return { success: true, data: { lifted } }
		})
		.post("/strikes/:id/ban-held", async ({ env, userId, keyId, councilAdmin, params, status }) => {
			if (!councilAdmin) return status(403, notAdmin())
			const id = parseId(params.id)
			if (id === null) return status(400, buildError(ErrorCode.INVALID_ID))
			if (!(await allowCouncilWrite(env, keyId)))
				return status(429, buildError(ErrorCode.RATE_LIMITED))
			switch (await banHeldVoters(env, id, userId)) {
				case "banned":
					return { success: true }
				case "not_found":
				case "nothing_held":
					return status(404, buildError(ErrorCode.NOT_FOUND))
				case "already_undone":
					return status(409, buildError(ErrorCode.STRIKE_ALREADY_UNDONE))
			}
		})
