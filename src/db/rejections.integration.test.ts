import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	wipeRevisionData,
} from "@/test/integration-harness"
import type { Env } from "@/types"
import type pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { createBoost, revokeBoost } from "./boost"
import { createBookmark, listActiveBookmarks } from "./council-bookmarks"
import { listCouncilEvents } from "./council-events"
import { getSealCandidates, getSealableVariants, rejectLyric, undoRejection } from "./rejections"

const kid = (n: number): string => n.toString(16).padStart(64, "0")
const NOW = Math.floor(Date.now() / 1000)

describeIntegration("rejections store (integration)", () => {
	let db: IntegrationDb
	let pool: pg.Pool
	let env: Env
	let userSeq = 0

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
		(await pool.query(sql, params)).rows[0] as T

	beforeAll(async () => {
		db = await openIntegrationDb()
		pool = db.pool
		env = db.env
	})

	afterAll(async () => {
		await pool.end()
	})

	function newUser(nickname: string | null = null): Promise<number> {
		userSeq++
		return insertUser(kid(userSeq), nickname)
	}

	async function insertUser(keyId: string, nickname: string | null): Promise<number> {
		const row = await one<{ id: number }>(
			"INSERT INTO users (key_id, nickname, created_at) VALUES ($1, $2, 1700000000) RETURNING id",
			[keyId, nickname]
		)
		return row.id
	}

	async function addToCommittee(userId: number): Promise<void> {
		await pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')", [
			userId,
		])
	}

	interface LyricOpts {
		videoId: string
		submitterId?: number | null
		effectiveScore?: number
		voteCount?: number
		downvotes?: number
		voteHidden?: boolean
		score?: number
		committeeApprovedAt?: number | null
		deletedById?: number | null
		createdAt?: number
		syncType?: string
		format?: string
		lyrics?: string
	}

	async function insertLyric(opts: LyricOpts): Promise<number> {
		const row = await one<{ id: number }>(
			`INSERT INTO lyrics
				(video_id, song, artist, duration, song_norm, artist_norm, lyrics, format, sync_type,
				 submitter_id, effective_score, vote_count, downvotes, score, committee_approved_at,
				 deleted_at, deleted_by_user_id, deleted_by_role, created_at, vote_hidden_since)
			 VALUES ($1,'Song','Artist',180,'song','artist',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
			 RETURNING id`,
			[
				opts.videoId,
				opts.lyrics ?? "gz",
				opts.format ?? "lrc",
				opts.syncType ?? "linesync",
				opts.submitterId ?? null,
				opts.effectiveScore ?? 1,
				opts.voteCount ?? 1,
				opts.downvotes ?? 0,
				opts.score ?? 1,
				opts.committeeApprovedAt ?? null,
				opts.deletedById != null ? NOW : null,
				opts.deletedById ?? null,
				opts.deletedById != null ? "admin" : null,
				opts.createdAt ?? NOW,
				opts.voteHidden ? NOW : null,
			]
		)
		return row.id
	}

	async function activeRejection(
		lyricsId: number
	): Promise<{ rejected_by: number; note: string | null; revoked_at: number | null } | undefined> {
		return one(
			"SELECT rejected_by, note, revoked_at FROM rejections WHERE lyrics_id = $1 AND revoked_at IS NULL",
			[lyricsId]
		)
	}

	beforeEach(() => wipeRevisionData(db))

	describe("getSealableVariants", () => {
		it("returns every eligible variant of one song, best first", async () => {
			const low = await insertLyric({ videoId: "song1", effectiveScore: 0.2 })
			const high = await insertLyric({ videoId: "song1", effectiveScore: 0.9 })
			await insertLyric({ videoId: "other", effectiveScore: 0.95 })

			const rows = await getSealableVariants(env, "song1")
			expect(rows.map((r) => r.id)).toEqual([high, low])
		})

		it("applies the same rules as the queue", async () => {
			const u = await newUser()
			await insertLyric({ videoId: "mixed", committeeApprovedAt: NOW })
			await insertLyric({ videoId: "mixed", deletedById: u })
			await insertLyric({ videoId: "mixed", effectiveScore: 0 })
			await insertLyric({
				videoId: "mixed",
				effectiveScore: 0.9,
				voteCount: 2,
				downvotes: 2,
				voteHidden: true,
				createdAt: NOW - 4 * 86400,
			})
			const council = await newUser()
			await addToCommittee(council)
			await insertLyric({ videoId: "mixed", submitterId: council })
			const rejected = await insertLyric({ videoId: "mixed" })
			await rejectLyric(env, rejected, council, { source: "web" })
			const keep = await insertLyric({ videoId: "mixed" })

			const rows = await getSealableVariants(env, "mixed")
			expect(rows.map((r) => r.id)).toEqual([keep])
		})

		it("includes a variant linked to the song from another video", async () => {
			const linked = await insertLyric({ videoId: "homeVideo0", effectiveScore: 0.5 })
			await pool.query("INSERT INTO lyrics_video_ids (lyrics_id, video_id) VALUES ($1, $2)", [
				linked,
				"altVideo00",
			])
			const rows = await getSealableVariants(env, "altVideo00")
			expect(rows.map((r) => r.id)).toEqual([linked])
		})

		it("returns [] for an unknown song", async () => {
			expect(await getSealableVariants(env, "nothing0000")).toEqual([])
		})
	})

	describe("getSealCandidates", () => {
		it("returns an eligible candidate with submitter display info", async () => {
			const submitter = await newUser("Nick")
			const id = await insertLyric({
				videoId: "vidA",
				submitterId: submitter,
				score: 7,
				voteCount: 4,
			})

			const rows = await getSealCandidates(env, { limit: 10, sort: "top-rated" })

			expect(rows).toHaveLength(1)
			const submitterKey = await one<{ key_id: string }>("SELECT key_id FROM users WHERE id = $1", [
				submitter,
			])
			expect(rows[0]).toMatchObject({
				id,
				video_id: "vidA",
				song: "Song",
				artist: "Artist",
				score: 7,
				vote_count: 4,
				submitter_nickname: "Nick",
			})
			expect(rows[0].submitter_key_id).toBe(submitterKey.key_id)
		})

		it("excludes sealed, deleted, non-positive-score, and actively-rejected lyrics", async () => {
			const u = await newUser()
			await insertLyric({ videoId: "vSealed", committeeApprovedAt: NOW })
			await insertLyric({ videoId: "vDeleted", deletedById: u })
			await insertLyric({ videoId: "vZero", effectiveScore: 0 })
			await insertLyric({ videoId: "vNeg", effectiveScore: -1 })
			const rejected = await insertLyric({ videoId: "vRejected" })
			const reviewer = await newUser()
			await addToCommittee(reviewer)
			await rejectLyric(env, rejected, reviewer, { source: "discord" })

			const keep = await insertLyric({ videoId: "vKeep" })
			const rows = await getSealCandidates(env, { limit: 25, sort: "top-rated" })

			expect(rows.map((r) => r.id)).toEqual([keep])
		})

		it("excludes a vote-hidden lyric even with positive stored score", async () => {
			await insertLyric({
				videoId: "vHidden",
				effectiveScore: 0.9,
				voteCount: 2,
				downvotes: 2,
				voteHidden: true,
				createdAt: NOW - 4 * 86400,
			})
			const rows = await getSealCandidates(env, { limit: 10, sort: "top-rated" })
			expect(rows).toHaveLength(0)
		})

		it("dedups to one best variant per video_id", async () => {
			await insertLyric({ videoId: "dupe", effectiveScore: 0.2, score: 1 })
			const best = await insertLyric({ videoId: "dupe", effectiveScore: 0.9, score: 9 })

			const rows = await getSealCandidates(env, { limit: 10, sort: "top-rated" })
			expect(rows).toHaveLength(1)
			expect(rows[0].id).toBe(best)
		})

		it("orders by effective_score for top-rated and vote_count for most-voted", async () => {
			await insertLyric({ videoId: "hiScore", effectiveScore: 0.9, voteCount: 2 })
			await insertLyric({ videoId: "hiVotes", effectiveScore: 0.4, voteCount: 50 })

			const topRated = await getSealCandidates(env, { limit: 10, sort: "top-rated" })
			expect(topRated.map((r) => r.video_id)).toEqual(["hiScore", "hiVotes"])

			const mostVoted = await getSealCandidates(env, { limit: 10, sort: "most-voted" })
			expect(mostVoted.map((r) => r.video_id)).toEqual(["hiVotes", "hiScore"])
		})

		it("respects the limit", async () => {
			for (let i = 0; i < 5; i++)
				await insertLyric({ videoId: `lim${i}`, effectiveScore: i / 10 + 0.1 })
			const rows = await getSealCandidates(env, { limit: 2, sort: "top-rated" })
			expect(rows).toHaveLength(2)
		})

		it("returns [] when nothing is eligible", async () => {
			expect(await getSealCandidates(env, { limit: 10, sort: "top-rated" })).toEqual([])
		})

		it("returns a candidate with a null submitter", async () => {
			await insertLyric({ videoId: "orphan", submitterId: null })
			const rows = await getSealCandidates(env, { limit: 10, sort: "top-rated" })
			expect(rows[0].submitter_key_id).toBeNull()
			expect(rows[0].submitter_nickname).toBeNull()
		})

		describe("committee submitters", () => {
			describe("happy paths", () => {
				it("excludes a lyric submitted by a committee member", async () => {
					const member = await newUser("Member")
					await addToCommittee(member)
					await insertLyric({ videoId: "vCouncil", submitterId: member })
					const keep = await insertLyric({ videoId: "vPublic", submitterId: await newUser() })

					const rows = await getSealCandidates(env, { limit: 10, sort: "top-rated" })
					expect(rows.map((r) => r.id)).toEqual([keep])
				})

				it("falls back to the best non-committee variant of the same video", async () => {
					const member = await newUser()
					await addToCommittee(member)
					await insertLyric({ videoId: "shared", submitterId: member, effectiveScore: 0.9 })
					const fallback = await insertLyric({
						videoId: "shared",
						submitterId: await newUser(),
						effectiveScore: 0.3,
					})

					const rows = await getSealCandidates(env, { limit: 10, sort: "top-rated" })
					expect(rows.map((r) => r.id)).toEqual([fallback])
				})

				it("excludes committee lyrics under most-voted too", async () => {
					const member = await newUser()
					await addToCommittee(member)
					await insertLyric({ videoId: "loud", submitterId: member, voteCount: 99 })
					const keep = await insertLyric({ videoId: "quiet", voteCount: 1 })

					const rows = await getSealCandidates(env, { limit: 10, sort: "most-voted" })
					expect(rows.map((r) => r.id)).toEqual([keep])
				})
			})

			describe("edge cases", () => {
				it("returns [] when every candidate is from a committee member", async () => {
					const member = await newUser()
					await addToCommittee(member)
					await insertLyric({ videoId: "only", submitterId: member })

					expect(await getSealCandidates(env, { limit: 10, sort: "top-rated" })).toEqual([])
				})

				it("does not hide non-committee lyrics while a committee exists", async () => {
					await addToCommittee(await newUser())
					const id = await insertLyric({ videoId: "vOther", submitterId: await newUser() })
					const orphan = await insertLyric({ videoId: "vOrphan", submitterId: null })

					const rows = await getSealCandidates(env, { limit: 10, sort: "top-rated" })
					expect(rows.map((r) => r.id).sort()).toEqual([id, orphan].sort())
				})
			})

			describe("invariants", () => {
				it("fills the limit with non-committee lyrics", async () => {
					const member = await newUser()
					await addToCommittee(member)
					await insertLyric({ videoId: "top1", submitterId: member, effectiveScore: 0.9 })
					await insertLyric({ videoId: "top2", submitterId: member, effectiveScore: 0.8 })
					const a = await insertLyric({ videoId: "mid1", effectiveScore: 0.5 })
					const b = await insertLyric({ videoId: "mid2", effectiveScore: 0.4 })
					await insertLyric({ videoId: "low", effectiveScore: 0.1 })

					const rows = await getSealCandidates(env, { limit: 2, sort: "top-rated" })
					expect(rows.map((r) => r.id)).toEqual([a, b])
				})

				it("shows the lyric again once the submitter leaves the committee", async () => {
					const member = await newUser()
					await addToCommittee(member)
					const id = await insertLyric({ videoId: "vLeaver", submitterId: member })
					expect(await getSealCandidates(env, { limit: 10, sort: "top-rated" })).toEqual([])

					await pool.query("DELETE FROM committee_members WHERE user_id = $1", [member])

					const rows = await getSealCandidates(env, { limit: 10, sort: "top-rated" })
					expect(rows.map((r) => r.id)).toEqual([id])
				})
			})
		})
	})

	describe("rejectLyric", () => {
		it("not_committee when the reviewer is not on the roster", async () => {
			const reviewer = await newUser()
			const id = await insertLyric({ videoId: "vNC" })
			expect(await rejectLyric(env, id, reviewer, { source: "discord" })).toEqual({
				ok: false,
				reason: "not_committee",
			})
		})

		it("lyric_not_found for a bogus lyrics id", async () => {
			const reviewer = await newUser()
			await addToCommittee(reviewer)
			expect(await rejectLyric(env, 999999, reviewer, { source: "discord" })).toEqual({
				ok: false,
				reason: "lyric_not_found",
			})
		})

		it("records a rejection with the reviewer and note", async () => {
			const reviewer = await newUser()
			await addToCommittee(reviewer)
			const id = await insertLyric({ videoId: "vRej" })

			expect(await rejectLyric(env, id, reviewer, { note: "bad sync", source: "discord" })).toEqual(
				{ ok: true, rejectionId: expect.any(Number) }
			)
			expect(await activeRejection(id)).toMatchObject({ rejected_by: reviewer, note: "bad sync" })
		})

		it("already_rejected when an active rejection exists", async () => {
			const reviewer = await newUser()
			await addToCommittee(reviewer)
			const id = await insertLyric({ videoId: "vDup" })
			await rejectLyric(env, id, reviewer, { source: "discord" })
			expect(await rejectLyric(env, id, reviewer, { source: "discord" })).toEqual({
				ok: false,
				reason: "already_rejected",
			})
		})

		it("sealed when the lyric carries an active seal", async () => {
			const reviewer = await newUser()
			await addToCommittee(reviewer)
			const id = await insertLyric({ videoId: "vSealed", submitterId: await newUser() })
			expect((await createBoost(env, reviewer, id, "web")).ok).toBe(true)

			expect(await rejectLyric(env, id, reviewer, { source: "discord" })).toEqual({
				ok: false,
				reason: "sealed",
			})
			expect(await activeRejection(id)).toBeUndefined()
		})

		it("rejects once the seal is revoked", async () => {
			const reviewer = await newUser()
			await addToCommittee(reviewer)
			const id = await insertLyric({ videoId: "vUnsealed", submitterId: await newUser() })
			await createBoost(env, reviewer, id, "web")
			await revokeBoost(env, reviewer, id, "web")

			expect(await rejectLyric(env, id, reviewer, { source: "discord" })).toEqual({
				ok: true,
				rejectionId: expect.any(Number),
			})
		})

		it("regression: a simultaneous seal and rejection leave exactly one decision", async () => {
			const sealer = await newUser()
			await addToCommittee(sealer)
			const rejecter = await newUser()
			await addToCommittee(rejecter)
			const submitter = await newUser()

			for (const videoId of ["vRace1", "vRace2", "vRace3", "vRace4", "vRace5"]) {
				const id = await insertLyric({ videoId, submitterId: submitter })
				const [seal, reject] = await Promise.all([
					createBoost(env, sealer, id, "web"),
					rejectLyric(env, id, rejecter, { source: "web" }),
				])
				expect([seal.ok, reject.ok].filter(Boolean)).toHaveLength(1)
				await revokeBoost(env, sealer, id, "web")
			}
		})

		it("regression: one member sealing and rejecting the same lyric at once does not deadlock", async () => {
			const member = await newUser()
			await addToCommittee(member)
			const submitter = await newUser()

			for (const videoId of [
				"vSelfRace1",
				"vSelfRace2",
				"vSelfRace3",
				"vSelfRace4",
				"vSelfRace5",
			]) {
				const id = await insertLyric({ videoId, submitterId: submitter })
				const [seal, reject] = await Promise.all([
					createBoost(env, member, id, "web"),
					rejectLyric(env, id, member, { source: "discord" }),
				])
				expect([seal.ok, reject.ok].filter(Boolean)).toHaveLength(1)
				await revokeBoost(env, member, id, "web")
			}
		})
	})

	describe("undoRejection", () => {
		it("not_committee when the actor is not on the roster", async () => {
			const actor = await newUser()
			const id = await insertLyric({ videoId: "vU" })
			expect(await undoRejection(env, id, actor, "discord", null)).toEqual({
				ok: false,
				reason: "not_committee",
			})
		})

		it("not_found when there is no active rejection", async () => {
			const actor = await newUser()
			await addToCommittee(actor)
			const id = await insertLyric({ videoId: "vNone" })
			expect(await undoRejection(env, id, actor, "discord", null)).toEqual({
				ok: false,
				reason: "not_found",
			})
		})

		it("revokes the active rejection and lets any council member undo", async () => {
			const rejecter = await newUser()
			await addToCommittee(rejecter)
			const other = await newUser()
			await addToCommittee(other)
			const id = await insertLyric({ videoId: "vUndo" })
			await rejectLyric(env, id, rejecter, { source: "discord" })

			expect(await undoRejection(env, id, other, "discord", null)).toEqual({ ok: true })
			expect(await activeRejection(id)).toBeUndefined()
		})

		it("allows re-rejection after an undo and keeps the old row as a log", async () => {
			const reviewer = await newUser()
			await addToCommittee(reviewer)
			const id = await insertLyric({ videoId: "vReRej" })
			await rejectLyric(env, id, reviewer, { source: "discord" })
			await undoRejection(env, id, reviewer, "discord", null)

			expect(await rejectLyric(env, id, reviewer, { source: "discord" })).toEqual({
				ok: true,
				rejectionId: expect.any(Number),
			})
			const count = await one<{ n: string }>(
				"SELECT COUNT(*) AS n FROM rejections WHERE lyrics_id = $1",
				[id]
			)
			expect(Number(count.n)).toBe(2)
		})

		it("records the revoke as an undo", async () => {
			const reviewer = await newUser()
			await addToCommittee(reviewer)
			const id = await insertLyric({ videoId: "vReason" })
			await rejectLyric(env, id, reviewer, { source: "web" })
			await undoRejection(env, id, reviewer, "web", null)

			const row = await one<{ revoke_reason: string | null }>(
				"SELECT revoke_reason FROM rejections WHERE lyrics_id = $1",
				[id]
			)
			expect(row.revoke_reason).toBe("undo")
		})

		describe("by rejection id", () => {
			async function rejectionIdOf(id: number, reviewer: number): Promise<number> {
				const result = await rejectLyric(env, id, reviewer, { source: "web" })
				if (!result.ok) throw new Error(result.reason)
				return result.rejectionId
			}

			it("revokes the named rejection while it is active and logs it", async () => {
				const reviewer = await newUser()
				await addToCommittee(reviewer)
				const id = await insertLyric({ videoId: "vById" })
				const rejectionId = await rejectionIdOf(id, reviewer)

				expect(await undoRejection(env, id, reviewer, "web", rejectionId)).toEqual({ ok: true })

				expect(await activeRejection(id)).toBeUndefined()
				const event = await one<{ ref_id: string }>(
					"SELECT ref_id FROM council_events WHERE kind = 'unreject' AND lyrics_id = $1",
					[id]
				)
				expect(Number(event.ref_id)).toBe(rejectionId)
			})

			it("not_found when the named rejection was already undone", async () => {
				const reviewer = await newUser()
				await addToCommittee(reviewer)
				const id = await insertLyric({ videoId: "vByIdTwice" })
				const rejectionId = await rejectionIdOf(id, reviewer)
				await undoRejection(env, id, reviewer, "web", rejectionId)

				expect(await undoRejection(env, id, reviewer, "web", rejectionId)).toEqual({
					ok: false,
					reason: "not_found",
				})
			})

			it("not_found when the named rejection belongs to another lyric", async () => {
				const reviewer = await newUser()
				await addToCommittee(reviewer)
				const id = await insertLyric({ videoId: "vByIdMine" })
				const other = await insertLyric({ videoId: "vByIdOther" })
				const otherRejection = await rejectionIdOf(other, reviewer)
				await rejectionIdOf(id, reviewer)

				expect(await undoRejection(env, id, reviewer, "web", otherRejection)).toEqual({
					ok: false,
					reason: "not_found",
				})
				expect(await activeRejection(id)).toBeDefined()
				expect(await activeRejection(other)).toBeDefined()
			})

			it("regression: naming a lapsed rejection leaves the newer rejection active", async () => {
				const mira = await newUser()
				const leo = await newUser()
				await addToCommittee(mira)
				await addToCommittee(leo)
				const id = await insertLyric({ videoId: "vByIdLapsed" })
				const first = await rejectionIdOf(id, mira)
				await pool.query(
					"UPDATE rejections SET revoked_at = $2, revoke_reason = 'edited' WHERE id = $1",
					[first, NOW]
				)
				await rejectionIdOf(id, leo)

				expect(await undoRejection(env, id, mira, "web", first)).toEqual({
					ok: false,
					reason: "not_found",
				})
				expect(await activeRejection(id)).toMatchObject({ rejected_by: leo })
				const unrejects = await one<{ n: string }>(
					"SELECT COUNT(*) AS n FROM council_events WHERE kind = 'unreject' AND lyrics_id = $1",
					[id]
				)
				expect(Number(unrejects.n)).toBe(0)
			})

			it("regression: a stale undo that names no rejection cannot revoke a newer one after a lapse", async () => {
				const mira = await newUser()
				const leo = await newUser()
				await addToCommittee(mira)
				await addToCommittee(leo)
				const id = await insertLyric({ videoId: "vStaleBotUndo" })
				const first = await rejectionIdOf(id, mira)
				await pool.query(
					"UPDATE rejections SET revoked_at = $2, revoke_reason = 'edited' WHERE id = $1",
					[first, NOW]
				)
				await rejectionIdOf(id, leo)

				expect(await undoRejection(env, id, mira, "discord", null)).toEqual({
					ok: false,
					reason: "not_found",
				})
				expect(await activeRejection(id)).toMatchObject({ rejected_by: leo })
			})

			it("still undoes by name after a lapse", async () => {
				const mira = await newUser()
				const leo = await newUser()
				await addToCommittee(mira)
				await addToCommittee(leo)
				const id = await insertLyric({ videoId: "vNamedAfterLapse" })
				const first = await rejectionIdOf(id, mira)
				await pool.query(
					"UPDATE rejections SET revoked_at = $2, revoke_reason = 'edited' WHERE id = $1",
					[first, NOW]
				)
				const second = await rejectionIdOf(id, leo)

				expect(await undoRejection(env, id, leo, "discord", second)).toEqual({ ok: true })
				expect(await activeRejection(id)).toBeUndefined()
			})
		})

		describe("error paths", () => {
			it("refuses an unknown revoke reason", async () => {
				const reviewer = await newUser()
				await addToCommittee(reviewer)
				const id = await insertLyric({ videoId: "vBadReason" })
				await rejectLyric(env, id, reviewer, { source: "web" })

				await expect(
					pool.query(
						"UPDATE rejections SET revoked_at = 1, revoke_reason = 'expired' WHERE lyrics_id = $1",
						[id]
					)
				).rejects.toThrow(/check constraint/)
			})
		})
	})

	describe("council log", () => {
		const log = async () =>
			(await listCouncilEvents(env, { includeBookmarks: false, limit: 50 })).events

		it("logs a rejection with its note, source and reviewer", async () => {
			const reviewer = await newUser("Mira")
			await addToCommittee(reviewer)
			const id = await insertLyric({ videoId: "vLogRej" })
			await rejectLyric(env, id, reviewer, {
				note: "Second verse runs 400 ms late.",
				source: "web",
			})
			const [event] = await log()
			expect(event).toMatchObject({
				kind: "reject",
				source: "web",
				note: "Second verse runs 400 ms late.",
				undone: false,
				actor: { displayName: "Mira" },
			})
		})

		it("regression: records who undid a rejection, not only when", async () => {
			const rejecter = await newUser("Mira")
			const undoer = await newUser("Ola")
			await addToCommittee(rejecter)
			await addToCommittee(undoer)
			const id = await insertLyric({ videoId: "vLogUndo" })
			await rejectLyric(env, id, rejecter, { source: "discord" })
			await undoRejection(env, id, undoer, "web", null)
			const events = await log()
			expect(events.map((e) => [e.kind, e.actor?.displayName, e.undone])).toEqual([
				["unreject", "Ola", false],
				["reject", "Mira", true],
			])
		})

		it("carries the rejection id and stays active until the rejection is revoked", async () => {
			const reviewer = await newUser()
			await addToCommittee(reviewer)
			const id = await insertLyric({ videoId: "vLogActive" })
			const result = await rejectLyric(env, id, reviewer, { source: "web" })
			if (!result.ok) throw new Error(result.reason)
			expect((await log())[0]).toMatchObject({
				kind: "reject",
				refId: result.rejectionId,
				active: true,
			})

			await undoRejection(env, id, reviewer, "web", result.rejectionId)

			const reject = (await log()).find((e) => e.kind === "reject")
			expect(reject).toMatchObject({ active: false, undone: true })
			expect((await log()).find((e) => e.kind === "unreject")?.active).toBe(false)
		})

		it("logs a duplicate rejection once", async () => {
			const reviewer = await newUser()
			await addToCommittee(reviewer)
			const id = await insertLyric({ videoId: "vLogDup" })
			await rejectLyric(env, id, reviewer, { source: "web" })
			await rejectLyric(env, id, reviewer, { source: "web" })
			expect(await log()).toHaveLength(1)
		})

		it("lifts an active bookmark on the rejected lyric", async () => {
			const reviewer = await newUser()
			const holder = await newUser()
			await addToCommittee(reviewer)
			await addToCommittee(holder)
			const id = await insertLyric({ videoId: "vLogBm" })
			expect((await createBookmark(env, holder, "seal", id, "web")).ok).toBe(true)
			await rejectLyric(env, id, reviewer, { source: "web" })
			expect(await listActiveBookmarks(env)).toEqual([])
		})
	})
})
