import { uncreditedSince } from "@/db/ai-songs"
import { awardRequestFilledXp } from "@/db/contribution-events"
import {
	AUTO_HIDE_PREDICATE_JOINED,
	AUTO_HIDE_WITH_SUBMITTER,
	recentlyReleased,
	videoServesExpr,
} from "@/db/predicates"
import { windowCutoff } from "@/db/requests"
import { advisoryXactLock, reusePlan } from "@/infra/database"
import { Logger } from "@/infra/logger"
import type { Env } from "@/types"

const log = new Logger("db")

export type RecordFulfillmentResult =
	| { recorded: true; id: number; demand: number; requestCount: number }
	| { recorded: false; reason: "already_fulfilled" | "no_live_demand" }

interface RecordFulfillmentParams {
	videoId: string
	lyricsId: number
	submitterId: number
	submitterKeyId: string
}

export async function recordFulfillment(
	env: Env,
	params: RecordFulfillmentParams,
	opts: { released?: boolean } = {}
): Promise<RecordFulfillmentResult> {
	const earlier = await env.DB.prepare(
		`SELECT l.id, l.submitter_id, u.key_id FROM lyrics l
		 JOIN users u ON u.id = l.submitter_id
		 WHERE l.video_id = ? AND l.id < ? AND l.deleted_at IS NULL
		   AND l.sync_type IN ('linesync', 'richsync')
		   AND NOT ${AUTO_HIDE_WITH_SUBMITTER} AND ${recentlyReleased("l.", "u")}
		   AND NOT EXISTS (SELECT 1 FROM request_fulfillments f WHERE f.lyrics_id = l.id)
		 ORDER BY l.id LIMIT 1`
	)
		.bind(params.videoId, params.lyricsId)
		.first<{ id: number; submitter_id: number; key_id: string }>()
	if (earlier) {
		await recordFulfillment(
			env,
			{
				videoId: params.videoId,
				lyricsId: earlier.id,
				submitterId: earlier.submitter_id,
				submitterKeyId: earlier.key_id,
			},
			{ released: true }
		)
	}
	const later = opts.released
		? "(l.id < ? OR EXISTS (SELECT 1 FROM request_fulfillments pf WHERE pf.lyrics_id = l.id))"
		: "l.id != ?"

	const result = await env.DB.transaction<RecordFulfillmentResult>(async (tx) => {
		await advisoryXactLock(tx, `fulfillment:${params.videoId}`)

		const recorded = await tx
			.prepare("SELECT 1 FROM request_fulfillments WHERE lyrics_id = ? LIMIT 1")
			.bind(params.lyricsId)
			.first()
		if (recorded !== null) {
			return { recorded: false, reason: "already_fulfilled" }
		}

		const priorServable = await tx
			.prepare(
				`SELECT 1 FROM lyrics l
				 LEFT JOIN users u ON u.id = l.submitter_id
				 WHERE ${videoServesExpr("l.")}
				   AND ${later}
				   AND l.sync_type IN ('linesync', 'richsync')
				   AND l.deleted_at IS NULL
				   AND NOT ${AUTO_HIDE_WITH_SUBMITTER}
				 LIMIT 1`
			)
			.bind(params.videoId, params.videoId, params.lyricsId)
			.first()

		if (priorServable !== null) {
			return { recorded: false, reason: "already_fulfilled" }
		}

		const snapshot = await tx
			.prepare(
				`SELECT COALESCE(SUM(weight), 0) AS demand, COUNT(*) AS request_count
				 FROM lyrics_requests
				 WHERE video_id = ?
				   AND created_at > ?
				   AND requester_id != ?`
			)
			.bind(params.videoId, windowCutoff(), params.submitterKeyId)
			.first<{ demand: number; request_count: number }>()

		const demand = Number(snapshot?.demand ?? 0)
		const requestCount = Number(snapshot?.request_count ?? 0)

		if (requestCount === 0) {
			return { recorded: false, reason: "no_live_demand" }
		}

		const inserted = await tx
			.prepare(
				`INSERT INTO request_fulfillments
				   (video_id, lyrics_id, submitter_id, demand_snapshot, request_count_snapshot)
				 VALUES (?, ?, ?, ?, ?)
				 RETURNING id`
			)
			.bind(params.videoId, params.lyricsId, params.submitterId, demand, requestCount)
			.first<{ id: number }>()

		await tx.prepare("DELETE FROM lyrics_requests WHERE video_id = ?").bind(params.videoId).run()

		log.info("fulfillment recorded", {
			videoId: params.videoId,
			lyricsId: params.lyricsId,
			submitterId: params.submitterId,
			demand,
			requestCount,
		})

		return { recorded: true, id: inserted!.id, demand, requestCount }
	})

	if (result.recorded) {
		await awardRequestFilledXp(env, params.submitterId, result.id).catch((err) =>
			log.warn("request-filled xp failed", { error: (err as Error).message })
		)
	}

	return result
}

const VISIBLE_FULFILLMENT = reusePlan(
	`SELECT f.demand_snapshot, f.request_count_snapshot, f.fulfilled_at
	 FROM request_fulfillments f
	 JOIN lyrics l ON l.id = f.lyrics_id
	 LEFT JOIN users u ON u.id = l.submitter_id
	 WHERE f.lyrics_id = ?
	   AND l.deleted_at IS NULL
	   AND NOT ${AUTO_HIDE_WITH_SUBMITTER}
	 LIMIT 1`
)

export async function getFulfillmentByLyricsId(
	env: Env,
	lyricsId: number
): Promise<{ demand: number; requestCount: number; fulfilledAt: number } | null> {
	const row = await env.DB.prepare(VISIBLE_FULFILLMENT)
		.bind(lyricsId)
		.first<{ demand_snapshot: number; request_count_snapshot: number; fulfilled_at: number }>()

	if (!row) return null
	return {
		demand: Number(row.demand_snapshot),
		requestCount: Number(row.request_count_snapshot),
		fulfilledAt: Number(row.fulfilled_at),
	}
}

/** A filled request that counts for its submitter: the lyric is live, visible and credited. */
export const CREDITED_FULFILLMENT = {
	from: "request_fulfillments f JOIN lyrics l ON l.id = f.lyrics_id",
	where: `l.deleted_at IS NULL
		AND NOT ${AUTO_HIDE_PREDICATE_JOINED}
		AND NOT ${uncreditedSince("l.video_id", "f.fulfilled_at")}`,
}

export async function getFulfillmentStatsBySubmitter(
	env: Env,
	submitterId: number
): Promise<{ fulfilledCount: number; fulfilledDemand: number }> {
	const row = await env.DB.prepare(
		`SELECT COUNT(*) AS count, COALESCE(SUM(f.demand_snapshot), 0) AS demand
		 FROM ${CREDITED_FULFILLMENT.from}
		 WHERE f.submitter_id = ? AND ${CREDITED_FULFILLMENT.where}`
	)
		.bind(submitterId)
		.first<{ count: number; demand: number }>()

	return {
		fulfilledCount: Number(row?.count ?? 0),
		fulfilledDemand: Number(row?.demand ?? 0),
	}
}
