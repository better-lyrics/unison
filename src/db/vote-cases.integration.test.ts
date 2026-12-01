import { config } from "@/config"
import { setBanned } from "@/db/bans"
import { castFlagVote, listOpenFlags, openCaseIfQualified } from "@/db/flags"
import { findByVideoId, softDeleteLyrics } from "@/db/lyrics"
import { updateReputations } from "@/db/reputation"
import { syncVoteCases } from "@/db/vote-cases"
import { castVote } from "@/db/votes"
import { recalculateScore } from "@/jobs/score-updater"
import {
	type IntegrationDb,
	scoreEveryCountedVote,
	describeIntegration,
	openIntegrationDb,
	seedCouncilMember,
	seedLyric,
	seedUser,
	wipeRevisionData,
} from "@/test/integration-harness"
import { readRevisionFixture } from "@/test/lyric-fixtures"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

const VIDEO = "LZTOfQiudx0"
const LRC = readRevisionFixture("amazing-grace.lrc")
const kid = (n: number): string => n.toString(16).padStart(64, "0")
const STANDING_AT = 1_700_000_000

describeIntegration("vote cases (integration)", () => {
	let db: IntegrationDb
	let submitter: number
	let lyricsId: number
	let council: number[]

	scoreEveryCountedVote()

	beforeAll(async () => {
		db = await openIntegrationDb()
	})

	afterAll(async () => {
		await wipeRevisionData(db)
		await db.pool.end()
	})

	beforeEach(async () => {
		await wipeRevisionData(db)
		submitter = await seedUser(db, kid(1))
		lyricsId = await seedLyric(db, submitter, { lyrics: LRC, format: "lrc", videoId: VIDEO })
		council = []
		for (let i = 0; i < config.council.reportFlags.removals + 1; i++) {
			council.push(await seedCouncilMember(db, kid(900 + i)))
		}
	})

	const voter = async (n: number, standing = false): Promise<number> => {
		const id = await seedUser(db, kid(n))
		await db.pool.query("UPDATE users SET created_at = 1700000000 WHERE id = $1", [id])
		if (standing) {
			await db.pool.query("UPDATE users SET standing_at = $2 WHERE id = $1", [id, STANDING_AT])
		}
		return id
	}

	const downvote = async (userId: number, at = Math.floor(Date.now() / 1000)) => {
		await db.pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at) VALUES ($1, $2, -1, 0, $3, $3)",
			[lyricsId, userId, at]
		)
	}

	const downvotedBy = async (from: number, count: number, standing = 0) => {
		for (let i = 0; i < count; i++) await downvote(await voter(from + i, i < standing))
		await recalculateScore(db.env, lyricsId, { waitForLock: true })
	}

	const cases = async (source = "votes") => {
		const { rows } = await db.pool.query<{ id: number; status: string }>(
			"SELECT id, status FROM report_cases WHERE lyrics_id = $1 AND source = $2 ORDER BY id",
			[lyricsId, source]
		)
		return rows.map((r) => ({ id: Number(r.id), status: r.status }))
	}

	const openCaseId = async (): Promise<number> => {
		const open = (await cases()).find((c) => c.status === "open")
		if (!open) throw new Error("expected an open votes case")
		return open.id
	}

	const lyricState = async () => {
		const { rows } = await db.pool.query<{
			vote_hidden_since: number | null
			council_hidden_at: number | null
		}>("SELECT vote_hidden_since, council_hidden_at FROM lyrics WHERE id = $1", [lyricsId])
		return rows[0]
	}

	const hide = (caseId: number, voterId: number) =>
		castFlagVote(db.env, caseId, voterId, true, null, "web")
	const keep = (caseId: number, voterId: number, note: string | null = null) =>
		castFlagVote(db.env, caseId, voterId, false, note, "web")

	describe("opening", () => {
		it("opens a case and keeps the lyric visible when the count rule holds without standing", async () => {
			await downvotedBy(10, 3)
			expect(await cases()).toEqual([{ id: expect.any(Number), status: "open" }])
			expect((await lyricState()).vote_hidden_since).toBeNull()
			expect((await findByVideoId(db.env, VIDEO))?.id).toBe(lyricsId)
		})

		it("does not spend a case id when a recalc finds the case already open", async () => {
			await downvotedBy(10, 3)
			const seq = async () =>
				Number(
					(await db.pool.query("SELECT last_value FROM report_cases_id_seq")).rows[0].last_value
				)
			const before = await seq()

			for (let i = 0; i < 3; i++) await recalculateScore(db.env, lyricsId, { waitForLock: true })

			expect(await seq()).toBe(before)
			expect(await cases()).toHaveLength(1)
		})

		it("hides instead of opening a case when enough downvoters have standing", async () => {
			await downvotedBy(10, 3, config.moderation.autoHide.minStandingDownvotes)
			expect(await cases()).toEqual([])
			expect((await lyricState()).vote_hidden_since).not.toBeNull()
		})

		it("opens a case once from the cron for a lyric that already sits in that state", async () => {
			for (let i = 0; i < 3; i++) await downvote(await voter(10 + i))
			await db.pool.query(
				"UPDATE lyrics SET vote_count = 3, downvotes = 3, effective_score = -1 WHERE id = $1",
				[lyricsId]
			)
			expect(await syncVoteCases(db.env)).toMatchObject({ opened: 1 })
			expect(await syncVoteCases(db.env)).toMatchObject({ opened: 0 })
			expect(await cases()).toHaveLength(1)
		})

		it("does not reopen after a keep until a new downvote arrives", async () => {
			await downvotedBy(10, 3)
			await keep(await openCaseId(), council[0])
			await recalculateScore(db.env, lyricsId, { waitForLock: true })
			await syncVoteCases(db.env)
			expect((await cases()).map((c) => c.status)).toEqual(["kept"])

			await db.pool.query(
				"UPDATE report_cases SET decided_at = decided_at - 60 WHERE lyrics_id = $1",
				[lyricsId]
			)
			await downvotedBy(20, 1)
			expect((await cases()).map((c) => c.status)).toEqual(["kept", "open"])
		})

		it("reopens after a keep when a downvote cast before it starts to count after it", async () => {
			await downvotedBy(10, 3)
			await keep(await openCaseId(), council[0])
			await db.pool.query(
				"UPDATE votes SET created_at = 1700000000, first_cast_at = 1700000000 WHERE lyrics_id = $1",
				[lyricsId]
			)
			await db.pool.query(
				"UPDATE report_cases SET decided_at = decided_at - 60 WHERE lyrics_id = $1",
				[lyricsId]
			)
			const now = Math.floor(Date.now() / 1000)
			await db.pool.query(
				"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at, counts_at) VALUES ($1, $2, -1, 0, $3, $3, $4)",
				[lyricsId, await voter(40), now - 120, now - 30]
			)
			await recalculateScore(db.env, lyricsId, { waitForLock: true })
			await syncVoteCases(db.env)

			expect((await cases()).map((c) => c.status)).toEqual(["kept", "open"])
		})

		it("reopens after a keep when a voter flips an earlier upvote to a downvote", async () => {
			const flipper = await voter(30)
			await db.pool.query(
				"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at) VALUES ($1, $2, 1, 0, 1700000000, 1700000000)",
				[lyricsId, flipper]
			)
			await downvotedBy(10, 4)
			await keep(await openCaseId(), council[0])
			await db.pool.query(
				"UPDATE votes SET created_at = 1700000000, first_cast_at = 1700000000 WHERE lyrics_id = $1",
				[lyricsId]
			)
			await db.pool.query(
				"UPDATE report_cases SET decided_at = decided_at - 60 WHERE lyrics_id = $1",
				[lyricsId]
			)
			await syncVoteCases(db.env)
			expect((await cases()).map((c) => c.status)).toEqual(["kept"])

			await castVote(db.env, lyricsId, flipper, -1)

			expect((await cases()).map((c) => c.status)).toEqual(["kept", "open"])
		})
	})

	describe("lapsing", () => {
		it("lapses when the lyric is hidden for another reason, and does not open on a hidden lyric", async () => {
			await downvotedBy(10, 3)
			await setBanned(db.env, kid(1), true)
			await syncVoteCases(db.env)
			expect((await cases()).map((c) => c.status)).toEqual(["lapsed"])

			await recalculateScore(db.env, lyricsId, { waitForLock: true })
			expect((await cases()).map((c) => c.status)).toEqual(["lapsed"])
		})

		it("lapses when an open reports case hides the lyric", async () => {
			await downvotedBy(10, 3)
			await db.pool.query("INSERT INTO report_cases (lyrics_id, source) VALUES ($1, 'reports')", [
				lyricsId,
			])
			await syncVoteCases(db.env)
			expect((await cases()).map((c) => c.status)).toEqual(["lapsed"])
		})

		it("lapses when a ban removes the downvotes", async () => {
			await downvotedBy(10, 3)
			await setBanned(db.env, kid(10), true)
			await setBanned(db.env, kid(11), true)
			expect((await cases()).map((c) => c.status)).toEqual(["lapsed"])
		})

		it("lapses on a soft delete", async () => {
			await downvotedBy(10, 3)
			await softDeleteLyrics(db.env, lyricsId, submitter, "submitter")
			expect((await cases()).map((c) => c.status)).toEqual(["lapsed"])
		})
	})

	describe("council decisions", () => {
		it("hides the lyric at the quorum and the derived penalty applies", async () => {
			await downvotedBy(10, 3)
			const caseId = await openCaseId()
			const needed = config.council.reportFlags.removals
			for (let i = 0; i < needed - 1; i++) {
				expect(await hide(caseId, council[i])).toMatchObject({ ok: true, status: "open" })
			}
			expect((await lyricState()).council_hidden_at).toBeNull()

			const before = await db.pool.query("SELECT reputation FROM users WHERE id = $1", [submitter])
			expect(await hide(caseId, council[needed - 1])).toMatchObject({
				ok: true,
				status: "hidden",
				lyricsId,
			})
			expect((await cases()).map((c) => c.status)).toEqual(["hidden"])
			expect((await lyricState()).council_hidden_at).not.toBeNull()
			expect(await findByVideoId(db.env, VIDEO)).toBeNull()

			await updateReputations(db.env, [submitter])
			const after = await db.pool.query("SELECT reputation FROM users WHERE id = $1", [submitter])
			expect(after.rows[0].reputation).toBeLessThan(before.rows[0].reputation)
			const { rows } = await db.pool.query(
				"SELECT kind FROM council_events WHERE ref_id = $1 ORDER BY id",
				[caseId]
			)
			expect(rows.map((r) => r.kind)).toEqual(Array(needed).fill("vote_case_hide"))
		})

		it("closes the case on one keep without touching the lyric", async () => {
			await downvotedBy(10, 3)
			const caseId = await openCaseId()
			expect(await keep(caseId, council[0], "Lyrics match the song")).toMatchObject({
				ok: true,
				status: "kept",
			})
			expect((await cases()).map((c) => c.status)).toEqual(["kept"])
			expect(await lyricState()).toEqual({ vote_hidden_since: null, council_hidden_at: null })
			const { rows } = await db.pool.query(
				"SELECT kind, note FROM council_events WHERE ref_id = $1",
				[caseId]
			)
			expect(rows).toEqual([{ kind: "vote_case_keep", note: "Lyrics match the song" }])
		})

		it("refuses a non-member and the submitter", async () => {
			await downvotedBy(10, 3)
			const caseId = await openCaseId()
			expect(await hide(caseId, await voter(50))).toEqual({ ok: false, reason: "not_committee" })
			await db.pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')", [
				submitter,
			])
			expect(await keep(caseId, submitter)).toEqual({ ok: false, reason: "conflict" })
			expect((await cases()).map((c) => c.status)).toEqual(["open"])
		})
	})

	describe("report cases stay separate", () => {
		const reportBy = async (from: number) => {
			for (let i = 0; i < config.moderation.reportHide.threshold; i++) {
				const reporter = await voter(from + i, true)
				await db.pool.query(
					"INSERT INTO reports (lyrics_id, user_id, reason) VALUES ($1, $2, 'spam')",
					[lyricsId, reporter]
				)
			}
		}

		it("keeps an open reports case and an open votes case side by side", async () => {
			await downvotedBy(10, 3)
			await reportBy(30)
			expect(await openCaseIfQualified(db.env, lyricsId)).toEqual(expect.any(Number))
			expect((await cases("reports")).map((c) => c.status)).toEqual(["open"])
			expect((await cases()).map((c) => c.status)).toEqual(["open"])
			expect((await listOpenFlags(db.env, null)).map((f) => f.source).sort()).toEqual([
				"reports",
				"votes",
			])
		})

		it("an open votes case does not hide the lyric and a kept one does not reset report qualification", async () => {
			await reportBy(30)
			await downvotedBy(10, 3)
			expect((await findByVideoId(db.env, VIDEO))?.id).toBe(lyricsId)
			await keep(await openCaseId(), council[0])
			expect(await openCaseIfQualified(db.env, lyricsId)).toEqual(expect.any(Number))
		})
	})
})
