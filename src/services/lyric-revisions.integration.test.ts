import { COMMUNITY_KEY_ID, config } from "@/config"
import { setBanned } from "@/db/bans"
import { createBookmark, listActiveBookmarks } from "@/db/council-bookmarks"
import { listCouncilEdits } from "@/db/council-edits"
import { listCouncilEvents } from "@/db/council-events"
import { getRevisionBar, listSuggestionsForOwner } from "@/db/lyric-revisions"
import {
	ackDiscord,
	discordQueue,
	listNotifications,
	markSeen,
	unreadCount,
} from "@/db/notifications"
import { getSealCandidates, getSealableVariants, rejectLyric, undoRejection } from "@/db/rejections"
import { D1Compat } from "@/infra/database"
import { queueOwnerReminders } from "@/jobs/notifications"
import type { JevCheckInput, JevGate } from "@/services/jev-gate"
import {
	type IntegrationDb,
	InterleavedDb,
	describeIntegration,
	holdRowLock,
	openIntegrationDb,
	seedCouncilMember,
	seedLyric,
	seedUser,
	waitForLockWaiters,
	wipeRevisionData,
} from "@/test/integration-harness"
import {
	AMAZING_GRACE_SPANISH,
	readMalformedTtml,
	readRevisionFixture,
	shiftLrc,
	swapWords,
	withTranslation,
} from "@/test/lyric-fixtures"
import type { DiffRow, Env } from "@/types"
import { compress, decompress } from "@/utils/compression"
import { extractComparableLines } from "@/utils/extract-text"
import { sha256Hex } from "@/utils/hash"
import { buildDiffRows } from "@/utils/lyric-diff"
import { shiftTtml } from "@/utils/ttml-timing"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
	type RevisionInput,
	approveRevision,
	compareWithLive,
	diffRevisions,
	getRevisionDetail,
	listPendingCards,
	listRevisions,
	previewRevision,
	rejectRevision,
	revertToRevision,
	saveRevision,
	withdrawPending,
} from "./lyric-revisions"

const LRC = readRevisionFixture("amazing-grace.lrc")
const TTML = readRevisionFixture("amazing-grace.ttml")
const OWNER_KEY = "a".repeat(64)
const HOME_VIDEO = "HsBfV2A5dUY"

const lrc = (lyrics: string, extra: Partial<RevisionInput> = {}): RevisionInput => ({
	lyrics,
	format: "lrc",
	language: "en",
	...extra,
})

describeIntegration("lyric revisions pipeline (integration)", () => {
	let db: IntegrationDb
	let owner: number
	let lyricId: number

	beforeAll(async () => {
		db = await openIntegrationDb()
	})

	afterAll(async () => {
		await db.pool.end()
	})

	beforeEach(async () => {
		await wipeRevisionData(db)
		owner = await seedUser(db, OWNER_KEY)
		lyricId = await seedLyric(db, owner, { lyrics: LRC, format: "lrc", videoId: HOME_VIDEO })
	})

	async function save(input: RevisionInput, env: Env = db.env) {
		const result = await saveRevision(env, lyricId, owner, input)
		if (!result.ok) throw new Error(`save failed: ${result.reason}`)
		return result.revision
	}

	async function seedProposer(keyId: string): Promise<number> {
		const id = await seedUser(db, keyId)
		await seedLyric(db, id, { lyrics: LRC, format: "lrc", videoId: `own${keyId.slice(0, 8)}` })
		return id
	}

	async function statuses(): Promise<Array<{ rev_no: number; status: string }>> {
		const { rows } = await db.pool.query(
			"SELECT rev_no, status FROM lyric_revisions WHERE lyrics_id = $1 ORDER BY rev_no",
			[lyricId]
		)
		return rows
	}

	async function insertHistory(
		lyricsId: number,
		authorId: number,
		count: number,
		createdAt: number
	): Promise<void> {
		for (let i = 0; i < count; i++) {
			await db.pool.query(
				`INSERT INTO lyric_revisions (lyrics_id, rev_no, lyrics, format, sync_type, content_hash,
					author_id, status, created_at)
				 VALUES ($1, (SELECT MAX(rev_no) + 1 FROM lyric_revisions WHERE lyrics_id = $1),
					'x', 'lrc', 'linesync', 'x', $2, 'superseded', $3)`,
				[lyricsId, authorId, createdAt]
			)
		}
	}

	async function revisionIdOf(lyricsId: number, revNo: number): Promise<number | undefined> {
		const { rows } = await db.pool.query<{ id: number }>(
			"SELECT id FROM lyric_revisions WHERE lyrics_id = $1 AND rev_no = $2",
			[lyricsId, revNo]
		)
		return rows[0]?.id
	}

	async function revisionId(revNo: number): Promise<number> {
		return (await revisionIdOf(lyricId, revNo))!
	}

	async function expectInvariants(): Promise<void> {
		const { rows: counts } = await db.pool.query(
			`SELECT count(*) FILTER (WHERE status = 'live')::int AS live,
				count(*) FILTER (WHERE status = 'pending')::int AS pending
			 FROM lyric_revisions WHERE lyrics_id = $1`,
			[lyricId]
		)
		expect(counts[0].live).toBe(1)
		expect(counts[0].pending).toBeLessThanOrEqual(1)
		const { rows } = await db.pool.query(
			`SELECT l.lyrics AS cached, l.format AS cached_format, l.sync_type AS cached_sync,
				l.language AS cached_language, l.isrc AS cached_isrc, l.album AS cached_album, r.*
			 FROM lyrics l JOIN lyric_revisions r ON r.id = l.current_revision_id
			 WHERE l.id = $1 AND r.status = 'live'`,
			[lyricId]
		)
		expect(rows).toHaveLength(1)
		const live = rows[0]
		expect(await decompress(live.cached)).toBe(await decompress(live.lyrics))
		expect(live.cached_format).toBe(live.format)
		expect(live.cached_sync).toBe(live.sync_type)
		expect(live.cached_language).toBe(live.language)
		expect(live.cached_isrc).toBe(live.isrc)
		if (live.album_known) expect(live.cached_album).toBe(live.album)
	}

	it("puts a small edit live and rewrites the lyric", async () => {
		const edited = swapWords(LRC, 2)
		const revision = await save(lrc(edited))

		expect(revision).toMatchObject({
			revNo: 2,
			status: "live",
			pendingReason: null,
			isAnchor: false,
			author: { displayName: expect.any(String) },
		})
		expect(revision.textDrift).toBeCloseTo(2 / 98, 5)
		const { rows } = await db.pool.query("SELECT lyrics FROM lyrics WHERE id = $1", [lyricId])
		expect(await decompress(rows[0].lyrics)).toBe(edited)
		expect(await statuses()).toEqual([
			{ rev_no: 1, status: "past" },
			{ rev_no: 2, status: "live" },
		])
		await expectInvariants()
	})

	it("clears the cache for every video the lyric serves when an edit goes live", async () => {
		await db.pool.query("INSERT INTO lyrics_video_ids (lyrics_id, video_id) VALUES ($1, $2)", [
			lyricId,
			"CDdvReNKKuk",
		])
		db.cache.store.set(`v:${HOME_VIDEO}`, "{}")
		db.cache.store.set("v:CDdvReNKKuk", "{}")

		await save(lrc(swapWords(LRC, 1)))

		expect(db.cache.store.has(`v:${HOME_VIDEO}`)).toBe(false)
		expect(db.cache.store.has("v:CDdvReNKKuk")).toBe(false)
	})

	it("keeps the cache when an edit only goes to review", async () => {
		db.cache.store.set(`v:${HOME_VIDEO}`, "{}")
		await save(lrc(swapWords(LRC, 15)))
		expect(db.cache.store.has(`v:${HOME_VIDEO}`)).toBe(true)
	})

	it("holds every edit to a sealed lyric for review", async () => {
		await db.pool.query(
			"UPDATE lyrics SET committee_approved_at = 1700000000, committee_approved_by = $2 WHERE id = $1",
			[lyricId, owner]
		)
		const revision = await save(lrc(swapWords(LRC, 1)))
		expect(revision).toMatchObject({ status: "pending", pendingReason: "sealed" })
		await expectInvariants()
	})

	describe("jev", () => {
		function recordingGate(
			verdict: () => Promise<{ flagged: boolean; probability: number | null }>
		) {
			const calls: JevCheckInput[] = []
			const gate: JevGate = {
				check: async (input) => {
					calls.push(input)
					return verdict()
				},
			}
			return { calls, env: { ...db.env, JEV: gate } }
		}

		it("holds an edit Jev flags and records the probability", async () => {
			const { env } = recordingGate(async () => ({ flagged: true, probability: 0.82 }))
			const revision = await save(lrc(swapWords(LRC, 1)), env)
			expect(revision).toMatchObject({ status: "pending", pendingReason: "flagged" })
			const { rows } = await db.pool.query(
				"SELECT jev_probability FROM lyric_revisions WHERE id = $1",
				[revision.id]
			)
			expect(rows[0].jev_probability).toBeCloseTo(0.82, 5)
			await expectInvariants()
		})

		it("puts an edit Jev does not flag live and records the probability", async () => {
			const { env } = recordingGate(async () => ({ flagged: false, probability: 0.12 }))
			const revision = await save(lrc(swapWords(LRC, 1)), env)
			expect(revision.status).toBe("live")
			const { rows } = await db.pool.query(
				"SELECT jev_probability FROM lyric_revisions WHERE id = $1",
				[revision.id]
			)
			expect(rows[0].jev_probability).toBeCloseTo(0.12, 5)
		})

		it("sends Jev the song, the artist, and the diff against the anchor", async () => {
			const { calls, env } = recordingGate(async () => ({ flagged: false, probability: 0.1 }))
			await save(lrc(swapWords(LRC, 1)), env)
			expect(calls).toHaveLength(1)
			expect(calls[0]).toMatchObject({
				lyricsId: lyricId,
				song: "Amazing Grace",
				artist: "Traditional",
			})
			expect(calls[0].diff).toContain("-[00:12.00] Amazing grace! How sweet the sound")
			expect(calls[0].diff).toContain("+[00:12.00] Amazing grace! How soft the sound")
		})

		describe("error paths", () => {
			it("puts the edit live when the Jev call fails", async () => {
				const { env } = recordingGate(async () => {
					throw new Error("TypeSafe returned 529")
				})
				expect((await save(lrc(swapWords(LRC, 1)), env)).status).toBe("live")
				await expectInvariants()
			})
		})

		describe("state changes between the unlocked and locked passes", () => {
			const seal = () =>
				db.pool.query(
					"UPDATE lyrics SET committee_approved_at = 1700000000, committee_approved_by = $2 WHERE id = $1",
					[lyricId, owner]
				)
			const unseal = () =>
				db.pool.query(
					"UPDATE lyrics SET committee_approved_at = NULL, committee_approved_by = NULL WHERE id = $1",
					[lyricId]
				)
			const once = (fn: () => Promise<unknown>) => {
				let done = false
				return async () => {
					if (done) return
					done = true
					await fn()
				}
			}

			it("regression: asks Jev before an edit goes live when the lyric is unsealed mid-save", async () => {
				await seal()
				const { calls, env } = recordingGate(async () => ({ flagged: true, probability: 0.91 }))
				const interleaved = new InterleavedDb(db.pool, { before: once(unseal) })
				const revision = await save(lrc(swapWords(LRC, 1)), { ...env, DB: interleaved })
				expect(calls).toHaveLength(1)
				expect(revision).toMatchObject({ status: "pending", pendingReason: "flagged" })
				await expectInvariants()
			})

			it("regression: asks Jev before an edit goes live when an approve moves the anchor mid-save", async () => {
				const council = await seedCouncilMember(db, "c".repeat(64))
				const pending = await save(lrc(swapWords(LRC, 15)))
				const { calls, env } = recordingGate(async () => ({ flagged: false, probability: 0.1 }))
				const interleaved = new InterleavedDb(db.pool, {
					before: once(async () => {
						await approveRevision(db.env, lyricId, pending.id, council, "discord")
					}),
				})
				const revision = await save(lrc(swapWords(LRC, 16)), { ...env, DB: interleaved })
				expect(calls).toHaveLength(1)
				expect(revision).toMatchObject({ status: "live", textDrift: expect.closeTo(1 / 98, 5) })
				await expectInvariants()
			})

			it("gives up with stale when the state keeps changing under the save", async () => {
				await seal()
				const { calls, env } = recordingGate(async () => ({ flagged: false, probability: 0.1 }))
				const interleaved = new InterleavedDb(db.pool, { before: unseal, after: seal })
				expect(
					await saveRevision({ ...env, DB: interleaved }, lyricId, owner, lrc(swapWords(LRC, 1)))
				).toEqual({ ok: false, reason: "stale" })
				expect(interleaved.transactions).toBe(3)
				expect(calls).toHaveLength(0)
				expect(await statuses()).toEqual([{ rev_no: 1, status: "live" }])
			})

			it("trusts the unlocked pass when Jev is disabled", async () => {
				await seal()
				const interleaved = new InterleavedDb(db.pool, { before: once(unseal) })
				const revision = await save(lrc(swapWords(LRC, 1)), { ...db.env, DB: interleaved })
				expect(revision.status).toBe("live")
				expect(interleaved.transactions).toBe(1)
			})
		})

		describe("invariants", () => {
			it("never asks Jev about an edit that already goes to review for its drift", async () => {
				const { calls, env } = recordingGate(async () => ({ flagged: true, probability: 0.99 }))
				const revision = await save(lrc(swapWords(LRC, 15)), env)
				expect(revision.pendingReason).toBe("large_text_drift")
				expect(calls).toHaveLength(0)
			})

			it("never asks Jev about an edit to a sealed lyric", async () => {
				await db.pool.query(
					"UPDATE lyrics SET committee_approved_at = 1700000000, committee_approved_by = $2 WHERE id = $1",
					[lyricId, owner]
				)
				const { calls, env } = recordingGate(async () => ({ flagged: true, probability: 0.99 }))
				expect((await save(lrc(swapWords(LRC, 1)), env)).pendingReason).toBe("sealed")
				expect(calls).toHaveLength(0)
			})

			it("never asks Jev during a preview", async () => {
				const { calls, env } = recordingGate(async () => ({ flagged: true, probability: 0.99 }))
				const result = await previewRevision(env, lyricId, owner, lrc(swapWords(LRC, 1)))
				expect(result).toMatchObject({ ok: true, preview: { outcome: { goesLive: true } } })
				expect(calls).toHaveLength(0)
			})

			it("never asks Jev about an edit whose lyrics match the anchor", async () => {
				await save(lrc(swapWords(LRC, 2)))
				const { calls, env } = recordingGate(async () => ({ flagged: true, probability: 0.99 }))
				expect((await save(lrc(LRC, { language: "es" }), env)).status).toBe("live")
				const reverted = await revertToRevision(env, lyricId, owner, await revisionId(1))
				expect(reverted).toMatchObject({ ok: true, revision: { status: "live" } })
				expect(calls).toHaveLength(0)
			})

			it("regression: never asks Jev about an edit that only moves lines under the minimum", async () => {
				const { calls, env } = recordingGate(async () => ({ flagged: true, probability: 0.99 }))
				const revision = await save(lrc(shiftLrc(LRC, () => 50)), env)
				expect(revision).toMatchObject({ status: "live", timingDrift: 0 })
				expect(calls).toHaveLength(0)
			})

			it("asks Jev about an edit that moves a line by the minimum", async () => {
				const { calls, env } = recordingGate(async () => ({ flagged: false, probability: 0.1 }))
				await save(lrc(shiftLrc(LRC, (i) => (i === 0 ? 100 : 0))), env)
				expect(calls).toHaveLength(1)
				expect(calls[0].diff).toContain("+[00:12.10] Amazing grace! How sweet the sound")
			})

			it("never asks Jev about a save that changes nothing", async () => {
				const { calls, env } = recordingGate(async () => ({ flagged: true, probability: 0.99 }))
				expect(await saveRevision(env, lyricId, owner, lrc(LRC))).toEqual({
					ok: false,
					reason: "no_changes",
				})
				expect(calls).toHaveLength(0)
			})
		})
	})

	describe("ttml head text", () => {
		const SPANISH_TTML = withTranslation(TTML, "es", AMAZING_GRACE_SPANISH)
		const retranslated = (edit: (line: string, index: number) => string) =>
			withTranslation(TTML, "es", AMAZING_GRACE_SPANISH.map(edit))
		let ttmlLyric: number

		beforeEach(async () => {
			ttmlLyric = await seedLyric(db, owner, {
				lyrics: SPANISH_TTML,
				format: "ttml",
				videoId: "ttmlspanish",
			})
		})

		function recordingGate(flagged: boolean) {
			const calls: JevCheckInput[] = []
			const gate: JevGate = {
				check: async (input) => {
					calls.push(input)
					return { flagged, probability: flagged ? 0.9 : 0.1 }
				},
			}
			return { calls, env: { ...db.env, JEV: gate } }
		}

		const saveTtml = async (lyrics: string, env: Env = db.env) => {
			const result = await saveRevision(env, ttmlLyric, owner, { lyrics, format: "ttml" })
			if (!result.ok) throw new Error(`save failed: ${result.reason}`)
			return result.revision
		}

		it("leaves a head-only translation change out of text drift and asks Jev about it", async () => {
			const { calls, env } = recordingGate(false)
			const revision = await saveTtml(
				retranslated((line, index) => (index === 1 ? "Que salvó a un alma como yo" : line)),
				env
			)
			expect(revision.status).toBe("live")
			expect(revision.textDrift).toBe(0)
			expect(revision.timingDrift).toBe(0)
			expect(calls).toHaveLength(1)
			expect(calls[0].diff).toContain("-[translation es L2] Que salvó a un desdichado como yo")
			expect(calls[0].diff).toContain("+[translation es L2] Que salvó a un alma como yo")
			expect(calls[0].lyrics).toContain("Amazing grace! How sweet the sound")
			expect(calls[0].lyrics).toContain("[translation es L2] Que salvó a un desdichado como yo")
			expect(calls[0].lyrics).not.toContain("Que salvó a un alma como yo")
		})

		it("holds a head-only translation change Jev flags", async () => {
			const { env } = recordingGate(true)
			const revision = await saveTtml(
				retranslated((line, index) => (index === 1 ? "Visita mi-tienda.example" : line)),
				env
			)
			expect(revision).toMatchObject({ status: "pending", pendingReason: "flagged" })
		})

		it("lets a large head replacement go live without text drift once Jev passes it", async () => {
			const { calls, env } = recordingGate(false)
			const revision = await saveTtml(
				retranslated((_, index) => `Línea traducida ${index}`),
				env
			)
			expect(revision).toMatchObject({ status: "live", textDrift: 0 })
			expect(calls).toHaveLength(1)
		})

		it("shows head changes in the council card diff", async () => {
			const { env } = recordingGate(true)
			const pending = await saveTtml(
				retranslated((_, index) => `Línea traducida ${index}`),
				env
			)
			const card = (await listPendingCards(db.env)).find((c) => c.revisionId === pending.id)
			expect(card?.diffFull).toContain("-[translation es L1] ¡Sublime gracia! Qué dulce el sonido")
			expect(card?.diffFull).toContain("+[translation es L1] Línea traducida 0")
			expect(card?.diffPreview).toContain("[translation es L1]")
		})

		it("diffs a head-only translation edit as body gaps and a head word row", async () => {
			const revision = await saveTtml(
				retranslated((line, index) => (index === 1 ? "Que salvó a un alma como yo" : line))
			)
			const diff = await diffRevisions(db.env, ttmlLyric, revision.id, null)
			expect(diff?.rows[0]).toEqual({ kind: "gap", count: 16 })
			expect(diff?.rows.filter((row) => row.kind !== "gap" && !("head" in row))).toEqual([])
			expect(diff?.rows.filter((row) => row.kind === "word")).toEqual([
				{
					kind: "word",
					lineNo: 3,
					startMs: null,
					head: { kind: "translation", lang: "es", line: 2 },
					parts: [
						["=", "Que salvó a un "],
						["-", "desdichado"],
						["+", "alma"],
						["=", " como yo"],
					],
				},
			])
		})

		describe("edge cases", () => {
			it("treats a whitespace-only head change as no change and skips Jev", async () => {
				const { calls, env } = recordingGate(true)
				const result = await saveRevision(env, ttmlLyric, owner, {
					lyrics: retranslated((line) => `  ${line}\n`),
					format: "ttml",
				})
				expect(result).toEqual({ ok: false, reason: "no_changes" })
				expect(calls).toHaveLength(0)
			})
		})
	})

	it("holds a large text change", async () => {
		const revision = await save(lrc(swapWords(LRC, 15)))
		expect(revision).toMatchObject({ status: "pending", pendingReason: "large_text_drift" })
		expect(revision.textDrift).toBeGreaterThan(0.15)
		await expectInvariants()
	})

	it("holds a non-uniform retime of more than 30% of the lines", async () => {
		const moved = new Set([1, 4, 7, 10, 13])
		const revision = await save(lrc(shiftLrc(LRC, (i) => (moved.has(i) ? 2500 : 0))))
		expect(revision).toMatchObject({ status: "pending", pendingReason: "large_timing_drift" })
		expect(revision.timingDrift).toBeCloseTo(5 / 16, 5)
	})

	it("puts a whole-lyric offset live", async () => {
		const revision = await save(lrc(shiftLrc(LRC, () => 1500)))
		expect(revision).toMatchObject({ status: "live", timingDrift: 0, textDrift: 0 })
	})

	it("puts a language and ISRC change live and normalizes the ISRC", async () => {
		const revision = await save(lrc(LRC, { language: "es", isrc: "us-rc1-76-07839" }))
		expect(revision.status).toBe("live")
		const { rows } = await db.pool.query("SELECT language, isrc FROM lyrics WHERE id = $1", [
			lyricId,
		])
		expect(rows[0]).toEqual({ language: "es", isrc: "USRC17607839" })
	})

	it("refuses a save that changes nothing", async () => {
		expect(await saveRevision(db.env, lyricId, owner, lrc(LRC))).toEqual({
			ok: false,
			reason: "no_changes",
		})
	})

	describe("language and isrc in the body", () => {
		const liveMetadata = async () =>
			(await db.pool.query("SELECT language, isrc FROM lyrics WHERE id = $1", [lyricId])).rows[0]

		it("keeps the current language and ISRC when the body leaves them out", async () => {
			await save(lrc(LRC, { isrc: "USRC17607839" }))
			const kept = await save({ lyrics: swapWords(LRC, 1), format: "lrc" })
			expect(kept.status).toBe("live")
			expect(await liveMetadata()).toEqual({ language: "en", isrc: "USRC17607839" })
			await expectInvariants()
		})

		it("clears a field sent as null", async () => {
			await save(lrc(LRC, { isrc: "USRC17607839" }))
			await save({ lyrics: LRC, format: "lrc", language: null, isrc: null })
			expect(await liveMetadata()).toEqual({ language: null, isrc: null })
			await expectInvariants()
		})

		it("clears a field sent as an empty string", async () => {
			await save(lrc(LRC, { isrc: "USRC17607839" }))
			await save({ lyrics: LRC, format: "lrc", language: "", isrc: "" })
			expect(await liveMetadata()).toEqual({ language: null, isrc: null })
		})

		it("sets a field sent with a value", async () => {
			await save({ lyrics: LRC, format: "lrc", isrc: "GBAYE0400001" })
			expect(await liveMetadata()).toEqual({ language: "en", isrc: "GBAYE0400001" })
		})

		describe("no-op check", () => {
			it("is a no-op when the body leaves both fields out and the lyrics match", async () => {
				expect(await saveRevision(db.env, lyricId, owner, { lyrics: LRC, format: "lrc" })).toEqual({
					ok: false,
					reason: "no_changes",
				})
			})

			it("is a no-op when the body sends the current values back unchanged", async () => {
				await save(lrc(LRC, { isrc: "USRC17607839" }))
				expect(
					await saveRevision(db.env, lyricId, owner, lrc(LRC, { isrc: "USRC17607839" }))
				).toEqual({ ok: false, reason: "no_changes" })
			})

			it("is a no-op when the current ISRC comes back in another spelling", async () => {
				await save(lrc(LRC, { isrc: "USRC17607839" }))
				expect(
					await saveRevision(db.env, lyricId, owner, lrc(LRC, { isrc: "us-rc1-76-07839" }))
				).toEqual({ ok: false, reason: "no_changes" })
			})
		})
	})

	describe("album in the body", () => {
		const MAX = config.validation.album.maxLength
		let albumLyric: number
		const saveAlbum = (input: RevisionInput, env: Env = db.env) =>
			saveRevision(env, albumLyric, owner, input)
		const liveAlbum = async () =>
			(await db.pool.query("SELECT album, album_norm FROM lyrics WHERE id = $1", [albumLyric]))
				.rows[0]
		const albumCheck = async (album: string | null | undefined) => {
			const result = await previewRevision(db.env, albumLyric, owner, lrc(LRC, { album }))
			if (!result.ok) throw new Error(result.reason)
			return result.preview.checks.find((check) => check.field === "album")
		}

		beforeEach(async () => {
			albumLyric = await seedLyric(db, owner, {
				lyrics: LRC,
				format: "lrc",
				videoId: "albumlyric1",
				album: "Hymns of Grace",
			})
		})

		it("sets an album sent with a value and trims it", async () => {
			const result = await saveAlbum(lrc(LRC, { album: "  Sacred Songs (Live)  " }))
			expect(result).toMatchObject({ ok: true, revision: { status: "live" } })
			expect(await liveAlbum()).toEqual({
				album: "Sacred Songs (Live)",
				album_norm: "sacred songs live",
			})
		})

		it("keeps the current album when the body leaves it out", async () => {
			await saveAlbum(lrc(swapWords(LRC, 1)))
			expect((await liveAlbum()).album).toBe("Hymns of Grace")
		})

		it("clears an album sent as null, an empty string, or only spaces", async () => {
			for (const cleared of [null, "", "   "]) {
				await db.pool.query(
					"UPDATE lyric_revisions SET album = 'Hymns of Grace' WHERE lyrics_id = $1",
					[albumLyric]
				)
				await db.pool.query("UPDATE lyrics SET album = 'Hymns of Grace' WHERE id = $1", [
					albumLyric,
				])
				expect(await saveAlbum(lrc(LRC, { album: cleared }))).toMatchObject({ ok: true })
				expect(await liveAlbum()).toEqual({ album: null, album_norm: null })
			}
		})

		it("stores the album on the revision and returns it in the detail", async () => {
			const result = await saveAlbum(lrc(LRC, { album: "Sacred Songs" }))
			if (!result.ok) throw new Error(result.reason)
			const detail = await getRevisionDetail(db.env, albumLyric, result.revision.id)
			expect(detail?.album).toBe("Sacred Songs")
			const first = await getRevisionDetail(
				db.env,
				albumLyric,
				(await revisionIdOf(albumLyric, 1))!
			)
			expect(first?.album).toBe("Hymns of Grace")
		})

		it("puts an album-only change live with zero drift and without asking Jev", async () => {
			const calls: unknown[] = []
			const gate: JevGate = {
				check: async (input) => {
					calls.push(input)
					return { flagged: true, probability: 0.99 }
				},
			}
			const result = await saveAlbum(lrc(LRC, { album: "Sacred Songs" }), { ...db.env, JEV: gate })
			expect(result).toMatchObject({
				ok: true,
				revision: { status: "live", textDrift: 0, timingDrift: 0 },
			})
			expect(calls).toHaveLength(0)
		})

		it("clears the cache for the lyric's videos when an album change goes live", async () => {
			db.cache.store.set("v:albumlyric1", "{}")
			await saveAlbum(lrc(LRC, { album: "Sacred Songs" }))
			expect(db.cache.store.has("v:albumlyric1")).toBe(false)
		})

		it("reverts to the target revision's album", async () => {
			await saveAlbum(lrc(LRC, { album: "Sacred Songs" }))
			const reverted = await revertToRevision(
				db.env,
				albumLyric,
				owner,
				(await revisionIdOf(albumLyric, 1))!
			)
			expect(reverted).toMatchObject({ ok: true, revision: { status: "live", revertsRevNo: 1 } })
			expect((await liveAlbum()).album).toBe("Hymns of Grace")
		})

		it("holds an album change on a sealed lyric until the council approves it", async () => {
			await db.pool.query(
				"UPDATE lyrics SET committee_approved_at = 1700000000, committee_approved_by = $2 WHERE id = $1",
				[albumLyric, owner]
			)
			const council = await seedCouncilMember(db, "c".repeat(64))
			const result = await saveAlbum(lrc(LRC, { album: "Sacred Songs" }))
			if (!result.ok) throw new Error(result.reason)
			expect(result.revision).toMatchObject({ status: "pending", pendingReason: "sealed" })
			expect((await liveAlbum()).album).toBe("Hymns of Grace")
			await approveRevision(db.env, albumLyric, result.revision.id, council, "discord")
			expect((await liveAlbum()).album).toBe("Sacred Songs")
		})

		describe("revisions written without an album", () => {
			const forgetAlbum = (where: string, params: unknown[]) =>
				db.pool.query(
					`UPDATE lyric_revisions SET album = NULL, album_known = FALSE WHERE ${where}`,
					params
				)
			const seal = () =>
				db.pool.query(
					"UPDATE lyrics SET committee_approved_at = 1700000000, committee_approved_by = $2 WHERE id = $1",
					[albumLyric, owner]
				)

			it("regression: keeps the lyric's album when the live revision has none and the body leaves it out", async () => {
				await forgetAlbum("lyrics_id = $1", [albumLyric])
				const result = await saveAlbum(lrc(swapWords(LRC, 1)))
				expect(result).toMatchObject({ ok: true, revision: { status: "live" } })
				expect(await liveAlbum()).toEqual({ album: "Hymns of Grace", album_norm: "hymns of grace" })
			})

			it("regression: compares the lyric's album for the no-op check", async () => {
				await forgetAlbum("lyrics_id = $1", [albumLyric])
				expect(await saveAlbum(lrc(LRC))).toEqual({ ok: false, reason: "no_changes" })
				expect(await saveAlbum(lrc(LRC, { album: "Hymns of Grace" }))).toEqual({
					ok: false,
					reason: "no_changes",
				})
			})

			it("regression: approving such a pending revision keeps the lyric's album", async () => {
				await seal()
				const council = await seedCouncilMember(db, "c".repeat(64))
				const result = await saveAlbum(lrc(swapWords(LRC, 1)))
				if (!result.ok) throw new Error(result.reason)
				await forgetAlbum("id = $1", [result.revision.id])
				await approveRevision(db.env, albumLyric, result.revision.id, council, "discord")
				expect(await liveAlbum()).toEqual({ album: "Hymns of Grace", album_norm: "hymns of grace" })
			})

			it("still clears the album when approving a revision that cleared it", async () => {
				await seal()
				const council = await seedCouncilMember(db, "c".repeat(64))
				const result = await saveAlbum(lrc(LRC, { album: null }))
				if (!result.ok) throw new Error(result.reason)
				await approveRevision(db.env, albumLyric, result.revision.id, council, "discord")
				expect(await liveAlbum()).toEqual({ album: null, album_norm: null })
			})

			it("keeps the current album when reverting to such a revision", async () => {
				await forgetAlbum("lyrics_id = $1", [albumLyric])
				await saveAlbum(lrc(swapWords(LRC, 1), { album: "Sacred Songs" }))
				const reverted = await revertToRevision(
					db.env,
					albumLyric,
					owner,
					(await revisionIdOf(albumLyric, 1))!
				)
				expect(reverted).toMatchObject({ ok: true, revision: { status: "live" } })
				expect((await liveAlbum()).album).toBe("Sacred Songs")
			})

			it("reports the lyric's album in the detail of such a revision", async () => {
				await forgetAlbum("lyrics_id = $1", [albumLyric])
				const detail = await getRevisionDetail(
					db.env,
					albumLyric,
					(await revisionIdOf(albumLyric, 1))!
				)
				expect(detail?.album).toBe("Hymns of Grace")
			})
		})

		describe("council cards", () => {
			const seal = () =>
				db.pool.query(
					"UPDATE lyrics SET committee_approved_at = 1700000000, committee_approved_by = $2 WHERE id = $1",
					[albumLyric, owner]
				)
			async function cardFor(input: RevisionInput) {
				await seal()
				const result = await saveAlbum(input)
				if (!result.ok) throw new Error(result.reason)
				const card = (await listPendingCards(db.env)).find(
					(c) => c.revisionId === result.revision.id
				)
				if (!card) throw new Error("no card")
				return { card, revisionId: result.revision.id }
			}

			it("shows an album-only change", async () => {
				const { card } = await cardFor(lrc(LRC, { album: "Sacred Songs" }))
				expect(card.diffPreview).toBe("-[album] Hymns of Grace\n+[album] Sacred Songs")
				expect(card.diffFull).toContain("-[album] Hymns of Grace\n+[album] Sacred Songs\n")
			})

			it("shows a language-only change", async () => {
				const { card } = await cardFor(lrc(LRC, { language: "es" }))
				expect(card.diffPreview).toBe("-[language] en\n+[language] es")
			})

			it("shows an ISRC-only change", async () => {
				const { card } = await cardFor(lrc(LRC, { isrc: "USRC17607839" }))
				expect(card.diffPreview).toBe("+[isrc] USRC17607839")
			})

			it("shows a cleared album", async () => {
				const { card } = await cardFor(lrc(LRC, { album: null }))
				expect(card.diffPreview).toBe("-[album] Hymns of Grace")
			})

			it("says timing changed slightly for an edit made only of moves under the minimum", async () => {
				const { card } = await cardFor(lrc(shiftLrc(LRC, () => 50)))
				expect(card.diffPreview).toBe("Timing changed slightly, no line moved by 100 ms or more.")
				expect(card.diffFull).toContain("Timing changed slightly, no line moved by 100 ms or more.")
			})

			it("shows metadata and lyric changes together", async () => {
				const { card } = await cardFor(lrc(swapWords(LRC, 1), { album: "Sacred Songs" }))
				expect(card.diffFull).toContain("-[album] Hymns of Grace\n")
				expect(card.diffFull).toContain("+[album] Sacred Songs\n")
				expect(card.diffFull).toContain("+[00:12.00] Amazing grace! How soft the sound")
			})

			it("shows no album line for a revision written without an album", async () => {
				const { revisionId } = await cardFor(lrc(swapWords(LRC, 1)))
				await db.pool.query(
					"UPDATE lyric_revisions SET album = NULL, album_known = FALSE WHERE id = $1",
					[revisionId]
				)
				const card = (await listPendingCards(db.env)).find((c) => c.revisionId === revisionId)
				expect(card?.diffFull).not.toContain("[album]")
			})
		})

		describe("preview", () => {
			it("reports the album the save would keep", async () => {
				expect(await albumCheck(undefined)).toEqual({
					field: "album",
					status: "ok",
					message: "Album: Hymns of Grace.",
				})
			})

			it("reports a cleared album", async () => {
				expect(await albumCheck(null)).toEqual({
					field: "album",
					status: "ok",
					message: "No album set.",
				})
			})

			it("reports an album over the length limit as bad", async () => {
				expect(await albumCheck("x".repeat(MAX + 1))).toEqual({
					field: "album",
					status: "bad",
					message: `Album names must be a single line of up to ${MAX} characters.`,
				})
			})

			it("regression: reports an album with a line break as bad", async () => {
				expect(await albumCheck("Hymns\n+[00:12.00] fake line")).toEqual({
					field: "album",
					status: "bad",
					message: `Album names must be a single line of up to ${MAX} characters.`,
				})
			})

			it("lists the album check after the ISRC check", async () => {
				const result = await previewRevision(db.env, albumLyric, owner, lrc(LRC))
				if (!result.ok) throw new Error(result.reason)
				expect(result.preview.checks.map((check) => check.field)).toEqual([
					"lyrics",
					"language",
					"isrc",
					"album",
				])
			})
		})

		describe("no-op check", () => {
			it("is a no-op when the body sends the current album back", async () => {
				expect(await saveAlbum(lrc(LRC, { album: "Hymns of Grace" }))).toEqual({
					ok: false,
					reason: "no_changes",
				})
			})

			it("is a no-op when the current album comes back with extra spaces", async () => {
				expect(await saveAlbum(lrc(LRC, { album: "  Hymns of Grace " }))).toEqual({
					ok: false,
					reason: "no_changes",
				})
			})

			it("is a no-op when clearing an album that is already empty", async () => {
				await saveAlbum(lrc(LRC, { album: null }))
				expect(await saveAlbum(lrc(LRC, { album: "" }))).toEqual({
					ok: false,
					reason: "no_changes",
				})
			})

			it("counts a case-only album change as a change", async () => {
				expect(await saveAlbum(lrc(LRC, { album: "hymns of grace" }))).toMatchObject({ ok: true })
			})
		})

		describe("edge cases", () => {
			it("accepts an album at exactly the length limit", async () => {
				expect(await saveAlbum(lrc(LRC, { album: "x".repeat(MAX) }))).toMatchObject({ ok: true })
			})

			it("measures the limit after trimming", async () => {
				expect(await saveAlbum(lrc(LRC, { album: ` ${"x".repeat(MAX)} ` }))).toMatchObject({
					ok: true,
				})
			})

			it("keeps unicode album names intact", async () => {
				await saveAlbum(lrc(LRC, { album: "今すぐ輪廻 (Beyoncé Remix)" }))
				expect(await liveAlbum()).toEqual({
					album: "今すぐ輪廻 (Beyoncé Remix)",
					album_norm: "今すぐ輪廻 beyonce remix",
				})
			})

			it("accepts an over-long album while it stays the current one", async () => {
				const long = "x".repeat(MAX + 5)
				await db.pool.query("UPDATE lyric_revisions SET album = $2 WHERE lyrics_id = $1", [
					albumLyric,
					long,
				])
				await db.pool.query("UPDATE lyrics SET album = $2 WHERE id = $1", [albumLyric, long])
				expect(await saveAlbum(lrc(swapWords(LRC, 1), { album: long }))).toMatchObject({
					ok: true,
				})
			})
		})

		describe("error paths", () => {
			it("regression: rejects an album with control characters and saves nothing", async () => {
				expect(
					await saveAlbum(lrc(swapWords(LRC, 1), { album: "Hymns\r\n-[album] x" }))
				).toMatchObject({
					ok: false,
					code: "INVALID_PAYLOAD",
				})
				expect((await liveAlbum()).album).toBe("Hymns of Grace")
			})

			it("rejects an album over the length limit with a hint and saves nothing", async () => {
				expect(await saveAlbum(lrc(swapWords(LRC, 1), { album: "x".repeat(MAX + 1) }))).toEqual({
					ok: false,
					reason: "invalid",
					code: "INVALID_PAYLOAD",
					hint: `Album names must be a single line of up to ${MAX} characters.`,
				})
				expect((await liveAlbum()).album).toBe("Hymns of Grace")
			})
		})

		describe("cross-field", () => {
			it("changes the album, language, ISRC and lyrics together in one revision", async () => {
				const result = await saveAlbum(
					lrc(swapWords(LRC, 1), { album: "Sacred Songs", language: "es", isrc: "USRC17607839" })
				)
				if (!result.ok) throw new Error(result.reason)
				const detail = await getRevisionDetail(db.env, albumLyric, result.revision.id)
				expect(detail).toMatchObject({
					album: "Sacred Songs",
					language: "es",
					isrc: "USRC17607839",
					lyrics: swapWords(LRC, 1),
				})
			})

			it("keeps the album when only the language changes", async () => {
				await saveAlbum(lrc(LRC, { language: "es" }))
				expect((await liveAlbum()).album).toBe("Hymns of Grace")
			})
		})
	})

	describe("edge cases", () => {
		it("counts clearing a set language as a change, not a no-op", async () => {
			const result = await saveRevision(db.env, lyricId, owner, lrc(LRC, { language: "" }))
			expect(result).toMatchObject({ ok: true, revision: { status: "live" } })
		})

		it("counts clearing a set ISRC as a change, and an empty ISRC as no ISRC", async () => {
			await save(lrc(LRC, { isrc: "USRC17607839" }))
			expect(await saveRevision(db.env, lyricId, owner, lrc(LRC, { isrc: "  " }))).toMatchObject({
				ok: true,
			})
			expect(await saveRevision(db.env, lyricId, owner, lrc(LRC, { isrc: null }))).toEqual({
				ok: false,
				reason: "no_changes",
			})
		})

		it("accepts a legacy language outside the list only while it stays unchanged", async () => {
			await db.pool.query("UPDATE lyric_revisions SET language = 'en-US' WHERE lyrics_id = $1", [
				lyricId,
			])
			expect(
				await saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1), { language: "en-US" }))
			).toMatchObject({ ok: true })
			expect(
				await saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 2), { language: "xx" }))
			).toMatchObject({ ok: false, reason: "invalid", code: "INVALID_PAYLOAD" })
		})

		it("accepts a self-serve language outside the curated list", async () => {
			expect(
				await saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1), { language: "bgc" }))
			).toMatchObject({ ok: true })
		})
	})

	it("refuses a revert by anyone but the owner", async () => {
		await save(lrc(swapWords(LRC, 2)))
		const stranger = await seedUser(db, "b".repeat(64))
		expect(await revertToRevision(db.env, lyricId, stranger, await revisionId(1))).toEqual({
			ok: false,
			reason: "not_owner",
		})
	})

	it("returns not found for a deleted or missing lyric", async () => {
		await db.pool.query(
			"UPDATE lyrics SET deleted_at = 1700000000, deleted_by_user_id = $2, deleted_by_role = 'submitter' WHERE id = $1",
			[lyricId, owner]
		)
		expect((await saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1)))).ok).toBe(false)
		expect(await saveRevision(db.env, 999_999, owner, lrc(swapWords(LRC, 1)))).toEqual({
			ok: false,
			reason: "not_found",
		})
	})

	it("rejects invalid content, language, and ISRC with the matching code", async () => {
		const brokenTtml = await saveRevision(db.env, lyricId, owner, {
			lyrics: "<tt><body><div><p>unclosed",
			format: "ttml",
		})
		expect(brokenTtml).toMatchObject({ ok: false, reason: "invalid", code: "TTML_MALFORMED" })
		expect(
			await saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1), { language: "klingon" }))
		).toMatchObject({ ok: false, reason: "invalid", code: "INVALID_PAYLOAD" })
		expect(
			await saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1), { isrc: "not-an-isrc" }))
		).toMatchObject({ ok: false, reason: "invalid", code: "INVALID_PAYLOAD" })
		expect(await statuses()).toEqual([{ rev_no: 1, status: "live" }])
	})

	describe("regressions: TTML that is not well-formed XML", () => {
		it("stores an edit with its missing standard prefix declared", async () => {
			const revision = await save({ lyrics: readMalformedTtml("unbound-prefix"), format: "ttml" })
			const detail = await getRevisionDetail(db.env, lyricId, revision.id)
			expect(detail?.lyrics).toContain(
				'<tt xmlns:itunes="http://music.apple.com/lyric-ttml-internal"'
			)
		})

		it("regression: rejects an edit wrapped in a code fence", async () => {
			const result = await saveRevision(db.env, lyricId, owner, {
				lyrics: readMalformedTtml("code-fence"),
				format: "ttml",
			})
			expect(result).toMatchObject({ ok: false, reason: "invalid", code: "TTML_MALFORMED" })
			expect(await statuses()).toEqual([{ rev_no: 1, status: "live" }])
		})

		it("regression: refuses to revert to a stored revision that is not well-formed", async () => {
			await save(lrc(swapWords(LRC, 1)))
			await db.pool.query(
				"UPDATE lyric_revisions SET lyrics = $2, format = 'ttml' WHERE lyrics_id = $1 AND rev_no = 1",
				[lyricId, await compress(readMalformedTtml("trailing-junk"))]
			)
			const reverted = await revertToRevision(db.env, lyricId, owner, await revisionId(1))
			expect(reverted).toMatchObject({ ok: false, reason: "invalid", code: "TTML_MALFORMED" })
			expect(await statuses()).toEqual([
				{ rev_no: 1, status: "past" },
				{ rev_no: 2, status: "live" },
			])
		})
	})

	describe("rate limits", () => {
		const now = () => Math.floor(Date.now() / 1000)

		it("allows five revisions per lyric in 24 hours", async () => {
			await insertHistory(lyricId, owner, 5, now())
			expect(await saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1)))).toEqual({
				ok: false,
				reason: "rate_limited",
			})
		})

		it("allows twenty revisions per user across lyrics in 24 hours", async () => {
			for (let i = 0; i < 4; i++) {
				const other = await seedLyric(db, owner, {
					lyrics: LRC,
					format: "lrc",
					videoId: `other${i}`,
				})
				await insertHistory(other, owner, 5, now())
			}
			expect(await saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1)))).toEqual({
				ok: false,
				reason: "rate_limited",
			})
		})

		it("regression: concurrent saves on several lyrics stop at exactly twenty for the user", async () => {
			const history = await seedLyric(db, owner, { lyrics: LRC, format: "lrc", videoId: "history" })
			await insertHistory(history, owner, 5, now())
			for (let i = 0; i < 3; i++) {
				const other = await seedLyric(db, owner, {
					lyrics: LRC,
					format: "lrc",
					videoId: `full${i}`,
				})
				await insertHistory(other, owner, i < 2 ? 5 : 4, now())
			}
			const targets = [lyricId]
			for (let i = 0; i < 4; i++) {
				targets.push(
					await seedLyric(db, owner, { lyrics: LRC, format: "lrc", videoId: `race${i}` })
				)
			}
			const results = await Promise.all(
				targets.map((id) => saveRevision(db.env, id, owner, lrc(swapWords(LRC, 1))))
			)
			expect(results.filter((r) => r.ok)).toHaveLength(1)
			expect(results.filter((r) => !r.ok && r.reason === "rate_limited")).toHaveLength(4)
			const { rows } = await db.pool.query(
				"SELECT count(*)::int AS n FROM lyric_revisions WHERE author_id = $1 AND rev_no > 1",
				[owner]
			)
			expect(rows[0].n).toBe(20)
		})

		it("counts a rolling window, so older revisions free up the slot", async () => {
			await insertHistory(lyricId, owner, 5, now() - 24 * 60 * 60 - 1)
			expect((await saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1)))).ok).toBe(true)
		})

		it("reports the remaining edits in the preview", async () => {
			await insertHistory(lyricId, owner, 2, now())
			const result = await previewRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1)))
			if (!result.ok) throw new Error(result.reason)
			expect(result.preview.rateLimit).toEqual({
				lyricRemaining: 3,
				lyricLimit: 5,
				userRemaining: 18,
				userLimit: 20,
			})
		})
	})

	describe("one pending slot", () => {
		it("supersedes the pending revision when a new one goes to review", async () => {
			await save(lrc(swapWords(LRC, 15)))
			await save(lrc(swapWords(LRC, 16)))
			expect(await statuses()).toEqual([
				{ rev_no: 1, status: "live" },
				{ rev_no: 2, status: "superseded" },
				{ rev_no: 3, status: "pending" },
			])
		})

		it("supersedes the pending revision when a new edit goes live", async () => {
			await save(lrc(swapWords(LRC, 15)))
			await save(lrc(swapWords(LRC, 1)))
			expect(await statuses()).toEqual([
				{ rev_no: 1, status: "past" },
				{ rev_no: 2, status: "superseded" },
				{ rev_no: 3, status: "live" },
			])
			await expectInvariants()
		})
	})

	describe("revert", () => {
		it("reverts to the anchor with zero drift and goes live", async () => {
			await save(lrc(swapWords(LRC, 10)))
			const reverted = await revertToRevision(db.env, lyricId, owner, await revisionId(1))
			if (!reverted.ok) throw new Error(reverted.reason)
			expect(reverted.revision).toMatchObject({
				revNo: 3,
				status: "live",
				revertsRevNo: 1,
				textDrift: 0,
				timingDrift: 0,
			})
			const { rows } = await db.pool.query("SELECT lyrics FROM lyrics WHERE id = $1", [lyricId])
			expect(await decompress(rows[0].lyrics)).toBe(LRC)
			await expectInvariants()
		})

		it("refuses to revert to the live revision", async () => {
			expect(await revertToRevision(db.env, lyricId, owner, await revisionId(1))).toEqual({
				ok: false,
				reason: "no_changes",
			})
		})

		it("only reverts to a revision that was live", async () => {
			const pending = await save(lrc(swapWords(LRC, 15)))
			expect(await revertToRevision(db.env, lyricId, owner, pending.id)).toEqual({
				ok: false,
				reason: "not_found",
			})
		})

		it("sends a revert on a sealed lyric to review", async () => {
			await save(lrc(swapWords(LRC, 3)))
			await db.pool.query(
				"UPDATE lyrics SET committee_approved_at = 1700000000, committee_approved_by = $2 WHERE id = $1",
				[lyricId, owner]
			)
			const reverted = await revertToRevision(db.env, lyricId, owner, await revisionId(1))
			expect(reverted).toMatchObject({
				ok: true,
				revision: { status: "pending", pendingReason: "sealed" },
			})
		})
	})

	describe("withdraw", () => {
		it("withdraws the pending revision", async () => {
			await save(lrc(swapWords(LRC, 15)))
			const result = await withdrawPending(db.env, lyricId, owner)
			expect(result).toMatchObject({ ok: true, revision: { revNo: 2, status: "withdrawn" } })
			await expectInvariants()
		})

		it("returns not found when nothing is pending", async () => {
			expect(await withdrawPending(db.env, lyricId, owner)).toEqual({
				ok: false,
				reason: "not_found",
			})
		})

		it("refuses anyone but the owner", async () => {
			await save(lrc(swapWords(LRC, 15)))
			const stranger = await seedUser(db, "b".repeat(64))
			expect(await withdrawPending(db.env, lyricId, stranger)).toEqual({
				ok: false,
				reason: "not_owner",
			})
		})
	})

	describe("council decisions", () => {
		it("approves a pending revision, makes it live, and moves the anchor", async () => {
			const council = await seedCouncilMember(db, "c".repeat(64))
			const pending = await save(lrc(swapWords(LRC, 15)))
			const approved = await approveRevision(db.env, lyricId, pending.id, council, "discord")
			expect(approved).toMatchObject({
				ok: true,
				revision: { status: "live", isAnchor: true, reviewedAt: expect.any(Number) },
			})
			await expectInvariants()

			const next = await save(lrc(swapWords(LRC, 16)))
			expect(next.status).toBe("live")
			expect(next.textDrift).toBeCloseTo(1 / 98, 5)
		})

		it("rejects with a note and shows it on the history", async () => {
			const council = await seedCouncilMember(db, "c".repeat(64))
			const pending = await save(lrc(swapWords(LRC, 15)))
			const rejected = await rejectRevision(
				db.env,
				lyricId,
				pending.id,
				council,
				"Keep the hymn text",
				"discord"
			)
			expect(rejected).toMatchObject({
				ok: true,
				revision: { status: "rejected", reviewNote: "Keep the hymn text" },
			})
			await expectInvariants()
		})

		it("logs an approval and lifts the bookmark on the edit", async () => {
			const council = await seedCouncilMember(db, "c".repeat(64))
			const holder = await seedCouncilMember(db, "d".repeat(64))
			const pending = await save(lrc(swapWords(LRC, 15)))
			expect((await createBookmark(db.env, holder, "edit", pending.id, "web")).ok).toBe(true)
			await approveRevision(db.env, lyricId, pending.id, council, "web")
			const { events } = await listCouncilEvents(db.env, { includeBookmarks: false, limit: 10 })
			expect(events.map((e) => [e.kind, e.source, e.lyric?.id])).toEqual([
				["edit_approve", "web", lyricId],
			])
			expect(await listActiveBookmarks(db.env)).toEqual([])
		})

		it("logs a rejected edit with its note", async () => {
			const council = await seedCouncilMember(db, "c".repeat(64))
			const pending = await save(lrc(swapWords(LRC, 15)))
			await rejectRevision(db.env, lyricId, pending.id, council, "Keep the hymn text", "discord")
			const { events } = await listCouncilEvents(db.env, { includeBookmarks: false, limit: 10 })
			expect(events[0]).toMatchObject({
				kind: "edit_reject",
				note: "Keep the hymn text",
				source: "discord",
			})
		})

		it("logs nothing when the decision is refused", async () => {
			const pending = await save(lrc(swapWords(LRC, 15)))
			await approveRevision(db.env, lyricId, pending.id, owner, "web")
			const { events } = await listCouncilEvents(db.env, { includeBookmarks: false, limit: 10 })
			expect(events).toEqual([])
		})

		it("refuses a reviewer outside the council", async () => {
			const pending = await save(lrc(swapWords(LRC, 15)))
			expect(await approveRevision(db.env, lyricId, pending.id, owner, "discord")).toEqual({
				ok: false,
				reason: "not_committee",
			})
		})

		describe("regressions", () => {
			it("regression: a second decision on the same revision is ALREADY_DECIDED", async () => {
				const council = await seedCouncilMember(db, "c".repeat(64))
				const pending = await save(lrc(swapWords(LRC, 15)))
				await approveRevision(db.env, lyricId, pending.id, council, "discord")
				expect(await approveRevision(db.env, lyricId, pending.id, council, "discord")).toEqual({
					ok: false,
					reason: "already_decided",
				})
				expect(await rejectRevision(db.env, lyricId, pending.id, council, null, "discord")).toEqual(
					{
						ok: false,
						reason: "already_decided",
					}
				)
			})

			it("regression: a decision on a superseded or withdrawn revision is STALE", async () => {
				const council = await seedCouncilMember(db, "c".repeat(64))
				const first = await save(lrc(swapWords(LRC, 15)))
				await save(lrc(swapWords(LRC, 16)))
				expect(await approveRevision(db.env, lyricId, first.id, council, "discord")).toEqual({
					ok: false,
					reason: "stale",
				})
				await withdrawPending(db.env, lyricId, owner)
				const { rows } = await db.pool.query(
					"SELECT id FROM lyric_revisions WHERE lyrics_id = $1 AND status = 'withdrawn'",
					[lyricId]
				)
				expect(await rejectRevision(db.env, lyricId, rows[0].id, council, null, "discord")).toEqual(
					{
						ok: false,
						reason: "stale",
					}
				)
			})

			it("regression: two council members deciding at once produce exactly one decision", async () => {
				const a = await seedCouncilMember(db, "c".repeat(64))
				const b = await seedCouncilMember(db, "d".repeat(64))
				const pending = await save(lrc(swapWords(LRC, 15)))
				const results = await Promise.all([
					approveRevision(db.env, lyricId, pending.id, a, "discord"),
					rejectRevision(db.env, lyricId, pending.id, b, null, "discord"),
				])
				expect(results.filter((r) => r.ok)).toHaveLength(1)
				expect(results.filter((r) => !r.ok && r.reason === "already_decided")).toHaveLength(1)
				await expectInvariants()
			})
		})
	})

	describe("patches", () => {
		let proposer: number

		beforeEach(async () => {
			proposer = await seedProposer("b".repeat(64))
		})

		async function propose(input: RevisionInput, author = proposer) {
			const result = await saveRevision(db.env, lyricId, author, input)
			if (!result.ok) throw new Error(`patch failed: ${result.reason}`)
			return result.revision
		}

		async function liveLyrics(): Promise<string> {
			const { rows } = await db.pool.query("SELECT lyrics FROM lyrics WHERE id = $1", [lyricId])
			return decompress(rows[0].lyrics)
		}

		const backdate = (revisionId: number) =>
			db.pool.query("UPDATE lyric_revisions SET created_at = $2 WHERE id = $1", [
				revisionId,
				Math.floor(Date.now() / 1000) - config.revisions.ownerDecisionSec - 1,
			])

		const councilEvents = async () =>
			(await listCouncilEvents(db.env, { includeBookmarks: true, limit: 10 })).events

		const sealLyric = (by: number) =>
			db.pool.query(
				"UPDATE lyrics SET committee_approved_at = 1700000000, committee_approved_by = $2 WHERE id = $1",
				[lyricId, by]
			)

		function recordingGate(flagged: boolean) {
			const calls: JevCheckInput[] = []
			const gate: JevGate = {
				check: async (input) => {
					calls.push(input)
					return { flagged, probability: flagged ? 0.9 : 0.1 }
				},
			}
			return { calls, env: { ...db.env, JEV: gate } }
		}

		it("stores a stranger's save as a pending suggestion and leaves the live lyric alone", async () => {
			const patch = await propose(lrc(swapWords(LRC, 1)))
			expect(patch).toMatchObject({ status: "pending", pendingReason: null })
			const { rows } = await db.pool.query("SELECT author_id FROM lyric_revisions WHERE id = $1", [
				patch.id,
			])
			expect(rows[0].author_id).toBe(proposer)
			expect(await liveLyrics()).toBe(LRC)
			await expectInvariants()
		})

		it("regression: a waiting suggestion stays out of the revision count old clients read", async () => {
			await propose(lrc(swapWords(LRC, 1)))
			const bar = await getRevisionBar(db.env.DB, { id: lyricId, created_at: 1700000000 })
			expect(bar.count).toBe((await listRevisions(db.env, lyricId))?.length)
		})

		it("never lets a stranger replace someone else's pending revision, only their own", async () => {
			const other = await seedProposer("f".repeat(64))
			const ownerEdit = await save(lrc(swapWords(LRC, 15)))
			expect(await saveRevision(db.env, lyricId, proposer, lrc(swapWords(LRC, 1)))).toEqual({
				ok: false,
				reason: "pending_taken",
			})
			await withdrawPending(db.env, lyricId, owner)

			const first = await propose(lrc(swapWords(LRC, 1)))
			expect(await saveRevision(db.env, lyricId, other, lrc(swapWords(LRC, 2)))).toEqual({
				ok: false,
				reason: "pending_taken",
			})
			const second = await propose(lrc(swapWords(LRC, 2)))
			expect(await statuses()).toEqual([
				{ rev_no: 1, status: "live" },
				{ rev_no: ownerEdit.revNo, status: "withdrawn" },
				{ rev_no: first.revNo, status: "superseded" },
				{ rev_no: second.revNo, status: "pending" },
			])
		})

		it("saves a banned stranger's suggestion like any other, and it never holds the slot", async () => {
			await db.pool.query("UPDATE users SET banned_at = 1700000000 WHERE id = $1", [proposer])
			const banned = await propose(lrc(swapWords(LRC, 1)))
			expect(banned).toMatchObject({ status: "pending", pendingReason: null })
			const other = await seedProposer("f".repeat(64))
			const patch = await propose(lrc(swapWords(LRC, 2)), other)
			expect(patch).toMatchObject({ status: "pending", pendingReason: null })
			expect(await statuses()).toEqual([
				{ rev_no: 1, status: "live" },
				{ rev_no: banned.revNo, status: "superseded" },
				{ rev_no: patch.revNo, status: "pending" },
			])
			expect((await listRevisions(db.env, lyricId))?.map((r) => r.revNo)).toEqual([1])
			expect(await getRevisionDetail(db.env, lyricId, banned.id)).toBeNull()
			expect(await diffRevisions(db.env, lyricId, banned.id, null)).toBeNull()
		})

		it("regression: a banned owner's own pending edit still holds the slot", async () => {
			await save(lrc(swapWords(LRC, 15)))
			await db.pool.query("UPDATE users SET banned_at = 1700000000 WHERE id = $1", [owner])
			const council = await seedCouncilMember(db, "c".repeat(64))
			expect(await saveRevision(db.env, lyricId, council, lrc(swapWords(LRC, 1)))).toEqual({
				ok: false,
				reason: "pending_taken",
			})
		})

		describe("trust floor", () => {
			const NEWCOMER_KEY = "d".repeat(64)

			const hideByVotes = (id: number) =>
				db.pool.query(
					"UPDATE lyrics SET vote_count = $2, downvotes = $2, effective_score = $3, vote_hidden_since = 1700000000 WHERE id = $1",
					[
						id,
						config.moderation.autoHide.minVotes,
						config.moderation.autoHide.maxEffectiveScore - 1,
					]
				)

			const ownLyric = (userId: number) =>
				seedLyric(db, userId, { lyrics: LRC, format: "lrc", videoId: "newcomer001" })

			async function expectRefused(userId: number) {
				const { calls, env } = recordingGate(false)
				const input = lrc(swapWords(LRC, 1))
				const refused = { ok: false, reason: "needs_lyric" }
				expect(await saveRevision(env, lyricId, userId, input)).toEqual(refused)
				expect(await previewRevision(env, lyricId, userId, input)).toEqual(refused)
				expect(await compareWithLive(env, lyricId, userId, input)).toEqual(refused)
				expect(calls).toEqual([])
				expect(await statuses()).toEqual([{ rev_no: 1, status: "live" }])
			}

			it("refuses an account with no lyric of its own on save, preview and compare", async () => {
				await expectRefused(await seedUser(db, NEWCOMER_KEY))
			})

			it("refuses an account whose only lyric is deleted", async () => {
				const newcomer = await seedUser(db, NEWCOMER_KEY)
				const own = await ownLyric(newcomer)
				await db.pool.query(
					"UPDATE lyrics SET deleted_at = 1700000000, deleted_by_user_id = $2, deleted_by_role = 'submitter' WHERE id = $1",
					[own, newcomer]
				)
				await expectRefused(newcomer)
			})

			it("refuses an account whose only lyric is hidden from public reads", async () => {
				const newcomer = await seedUser(db, NEWCOMER_KEY)
				await hideByVotes(await ownLyric(newcomer))
				await expectRefused(newcomer)
			})

			it("lets an account with one live lyric suggest", async () => {
				const newcomer = await seedUser(db, NEWCOMER_KEY)
				await ownLyric(newcomer)
				const preview = await previewRevision(db.env, lyricId, newcomer, lrc(swapWords(LRC, 1)))
				expect(preview.ok).toBe(true)
				const patch = await propose(lrc(swapWords(LRC, 1)), newcomer)
				expect(patch.status).toBe("pending")
			})

			it("lets a council member with no lyric suggest", async () => {
				const member = await seedCouncilMember(db, NEWCOMER_KEY)
				const patch = await propose(lrc(swapWords(LRC, 1)), member)
				expect(patch.status).toBe("pending")
			})

			it("never holds the owner to it, even when their only lyric is hidden", async () => {
				await hideByVotes(lyricId)
				const preview = await previewRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1)))
				expect(preview.ok).toBe(true)
				expect((await save(lrc(swapWords(LRC, 1)))).status).toBe("live")
			})
		})

		it("sends a suggestion Jev flags to the council at once", async () => {
			const { calls, env } = recordingGate(true)
			const result = await saveRevision(env, lyricId, proposer, lrc(swapWords(LRC, 1)))
			expect(calls).toHaveLength(1)
			expect(result).toMatchObject({
				ok: true,
				revision: { status: "pending", pendingReason: "flagged" },
			})
			expect((await listPendingCards(db.env)).map((c) => c.pendingReason)).toEqual(["flagged"])
		})

		it("stores the proposer's note on a suggestion and none on an owner save", async () => {
			const patch = await propose(lrc(swapWords(LRC, 1), { note: "Fixed the second verse" }))
			const ownerEdit = await save(lrc(swapWords(LRC, 2), { note: "Ignored" }))
			const { rows } = await db.pool.query(
				"SELECT id, author_note FROM lyric_revisions WHERE id = ANY($1) ORDER BY id",
				[[patch.id, ownerEdit.id]]
			)
			expect(rows).toEqual([
				{ id: patch.id, author_note: "Fixed the second verse" },
				{ id: ownerEdit.id, author_note: null },
			])
		})

		it("lets an owner save supersede a pending suggestion", async () => {
			await propose(lrc(swapWords(LRC, 1)))
			expect((await save(lrc(swapWords(LRC, 2)))).status).toBe("live")
			expect(await statuses()).toEqual([
				{ rev_no: 1, status: "past" },
				{ rev_no: 2, status: "superseded" },
				{ rev_no: 3, status: "live" },
			])
		})

		it("lets the owner approve a suggestion without moving the anchor or logging a council event", async () => {
			for (const swaps of [5, 10]) {
				const patch = await propose(lrc(swapWords(LRC, swaps)))
				const approved = await approveRevision(db.env, lyricId, patch.id, owner, "web")
				expect(approved).toMatchObject({
					ok: true,
					revision: { status: "live", isAnchor: false, reviewedAt: expect.any(Number) },
				})
				expect(await liveLyrics()).toBe(swapWords(LRC, swaps))
			}
			const { rows } = await db.pool.query(
				`SELECT r.author_id, r.reviewed_by, l.anchor_revision_id = $2 AS anchor_kept
				 FROM lyrics l JOIN lyric_revisions r ON r.id = l.current_revision_id WHERE l.id = $1`,
				[lyricId, await revisionId(1)]
			)
			expect(rows[0]).toEqual({ author_id: proposer, reviewed_by: owner, anchor_kept: true })
			expect(await propose(lrc(swapWords(LRC, 15)))).toMatchObject({
				pendingReason: "large_text_drift",
			})
			expect(await councilEvents()).toEqual([])
			await expectInvariants()
		})

		it("lets the owner reject but not approve a suggestion held for another reason", async () => {
			const patch = await propose(lrc(swapWords(LRC, 15)))
			expect(patch.pendingReason).toBe("large_text_drift")
			expect(await approveRevision(db.env, lyricId, patch.id, owner, "web")).toEqual({
				ok: false,
				reason: "not_committee",
			})
			expect(await rejectRevision(db.env, lyricId, patch.id, owner, "no", "web")).toMatchObject({
				ok: true,
				revision: { status: "rejected", reviewNote: "no" },
			})
			expect(await councilEvents()).toEqual([])
		})

		it("refuses a decision from the suggestion's author or from someone outside the council", async () => {
			const author = await seedCouncilMember(db, "c".repeat(64))
			const outsider = await seedUser(db, "f".repeat(64))
			const patch = await propose(lrc(swapWords(LRC, 15)), author)
			expect(await approveRevision(db.env, lyricId, patch.id, author, "web")).toEqual({
				ok: false,
				reason: "own_patch",
			})
			expect(await rejectRevision(db.env, lyricId, patch.id, author, null, "web")).toEqual({
				ok: false,
				reason: "own_patch",
			})
			expect(await rejectRevision(db.env, lyricId, patch.id, outsider, null, "web")).toEqual({
				ok: false,
				reason: "not_committee",
			})
		})

		it("keeps the council off a suggestion until the owner's window closes", async () => {
			const council = await seedCouncilMember(db, "c".repeat(64))
			const patch = await propose(lrc(swapWords(LRC, 1)))
			expect(await approveRevision(db.env, lyricId, patch.id, council, "web")).toEqual({
				ok: false,
				reason: "owner_window",
			})
			await backdate(patch.id)
			expect(await approveRevision(db.env, lyricId, patch.id, council, "web")).toMatchObject({
				ok: true,
				revision: { status: "live", isAnchor: true },
			})
			expect((await councilEvents()).map((e) => e.kind)).toEqual(["edit_approve"])
		})

		it("hands a suggestion to the council at once when the lyric is sealed after it was made", async () => {
			const council = await seedCouncilMember(db, "c".repeat(64))
			const patch = await propose(lrc(swapWords(LRC, 1)))
			await sealLyric(council)
			expect(await approveRevision(db.env, lyricId, patch.id, owner, "web")).toEqual({
				ok: false,
				reason: "not_committee",
			})
			expect(await approveRevision(db.env, lyricId, patch.id, council, "web")).toMatchObject({
				ok: true,
				revision: { status: "live", isAnchor: true },
			})
		})

		it("regression: the community account owns its lyrics like any other owner", async () => {
			const community = await seedUser(db, COMMUNITY_KEY_ID)
			await db.pool.query("UPDATE lyrics SET submitter_id = $2 WHERE id = $1", [lyricId, community])
			const patch = await propose(lrc(swapWords(LRC, 1)))
			const bar = await getRevisionBar(db.env.DB, { id: lyricId, created_at: 1700000000 })
			expect(bar.suggestion).toMatchObject({ decider: "owner" })
			expect(bar.suggestion?.councilDecidesAt).not.toBeNull()
			expect((await listCouncilEdits(db.env)).items).toEqual([])
			expect(await approveRevision(db.env, lyricId, patch.id, community, "web")).toMatchObject({
				ok: true,
				revision: { status: "live" },
			})
		})

		it("lists a suggestion on a sealed lyric for the council inside the owner's window", async () => {
			const patch = await propose(lrc(swapWords(LRC, 1)))
			await sealLyric(owner)
			expect((await listPendingCards(db.env)).map((c) => c.revisionId)).toEqual([patch.id])
			expect((await listCouncilEdits(db.env)).items).toMatchObject([
				{ revisionId: patch.id, ownerless: false },
			])
		})

		it("lets only the author withdraw a suggestion", async () => {
			await propose(lrc(swapWords(LRC, 1)))
			expect(await withdrawPending(db.env, lyricId, owner)).toEqual({
				ok: false,
				reason: "not_owner",
			})
			expect(await withdrawPending(db.env, lyricId, proposer)).toMatchObject({
				ok: true,
				revision: { status: "withdrawn" },
			})
		})

		it("hides a suggestion from the council queues while the owner's window is open", async () => {
			const patch = await propose(lrc(swapWords(LRC, 1)))
			expect(await listPendingCards(db.env)).toEqual([])
			expect((await listCouncilEdits(db.env)).items).toEqual([])
			await backdate(patch.id)
			expect((await listPendingCards(db.env)).map((c) => c.revisionId)).toEqual([patch.id])
			expect((await listCouncilEdits(db.env)).items.map((c) => c.revisionId)).toEqual([patch.id])
		})

		it("keeps suggestions out of the owner's per-lyric edit budget", async () => {
			const now = Math.floor(Date.now() / 1000)
			await insertHistory(lyricId, proposer, config.revisions.patchesPerLyricPerWindow, now)
			expect(await saveRevision(db.env, lyricId, proposer, lrc(swapWords(LRC, 1)))).toEqual({
				ok: false,
				reason: "rate_limited",
			})
			expect((await save(lrc(swapWords(LRC, 1)))).status).toBe("live")
		})

		it("withdraws a proposer's pending suggestions when the account is banned", async () => {
			const patch = await propose(lrc(swapWords(LRC, 1)))
			await backdate(patch.id)
			await setBanned(db.env, "b".repeat(64), true)
			expect((await statuses()).at(-1)).toEqual({ rev_no: patch.revNo, status: "withdrawn" })
			await setBanned(db.env, "b".repeat(64), false)
			expect((await statuses()).at(-1)).toEqual({ rev_no: patch.revNo, status: "withdrawn" })
			const another = await seedProposer("f".repeat(64))
			expect(await propose(lrc(swapWords(LRC, 2)), another)).toMatchObject({ status: "pending" })
		})

		const actOnProposer = async () => {
			await db.pool.query("UPDATE users SET created_at = $2 WHERE id = $1", [
				proposer,
				Math.floor(Date.now() / 1000) - 60,
			])
			expect(await setBanned(db.env, "b".repeat(64), true, { source: "edge" })).toBe(true)
		}

		it("leaves a pending suggestion for its author to withdraw after an auto action", async () => {
			const patch = await propose(lrc(swapWords(LRC, 1)))
			await actOnProposer()
			expect((await statuses()).at(-1)).toEqual({ rev_no: patch.revNo, status: "pending" })
			expect(await withdrawPending(db.env, lyricId, proposer)).toMatchObject({ ok: true })
		})

		it("regression: nobody can approve a pending suggestion whose author is banned", async () => {
			const patch = await propose(lrc(swapWords(LRC, 1)))
			await actOnProposer()
			expect(await approveRevision(db.env, lyricId, patch.id, owner, "web")).toEqual({
				ok: false,
				reason: "not_found",
			})
		})

		it("regression: a ban that lands while a suggestion is saving still withdraws it", async () => {
			let ban: Promise<boolean> | undefined
			const banBeforeCommit = new (class extends D1Compat {
				override async transaction<T>(fn: (tx: D1Compat) => Promise<T>): Promise<T> {
					return super.transaction(async (tx) => {
						const result = await fn(tx)
						ban ??= setBanned(db.env, "b".repeat(64), true)
						await Promise.race([ban, new Promise((resolve) => setTimeout(resolve, 200))])
						return result
					})
				}
			})(db.pool)
			await saveRevision(
				{ ...db.env, DB: banBeforeCommit },
				lyricId,
				proposer,
				lrc(swapWords(LRC, 1))
			)
			await ban
			expect((await statuses()).at(-1)).toMatchObject({ status: "withdrawn" })
		})

		it("regression: a ban that withdraws a suggestion while it is being approved wins", async () => {
			const patch = await propose(lrc(swapWords(LRC, 1)))
			const release = await holdRowLock(
				db.pool,
				"SELECT id FROM lyric_revisions WHERE lyrics_id = $1 AND status = 'live' FOR UPDATE",
				[lyricId]
			)
			const approving = approveRevision(db.env, lyricId, patch.id, owner, "web")
			await waitForLockWaiters(db.pool, 1)
			await setBanned(db.env, "b".repeat(64), true)
			await release()
			expect(await approving).toEqual({ ok: false, reason: "stale" })
			expect((await statuses()).map((r) => r.status)).toEqual(["live", "withdrawn"])
		})

		it("hides a suggestion whose author is banned from the bar, the inbox and the council", async () => {
			const patch = await propose(lrc(swapWords(LRC, 1)))
			await backdate(patch.id)
			await db.pool.query("UPDATE users SET banned_at = 1700000000 WHERE id = $1", [proposer])
			const bar = await getRevisionBar(db.env.DB, { id: lyricId, created_at: 1700000000 })
			expect(bar.suggestion).toBeUndefined()
			expect(await listSuggestionsForOwner(db.env.DB, owner, 10)).toEqual([])
			expect(await listPendingCards(db.env)).toEqual([])
			expect((await listCouncilEdits(db.env)).items).toEqual([])
		})

		it("credits each approved suggestion's author on the bar, newest first, never the owner", async () => {
			const other = await seedProposer("f".repeat(64))
			await db.pool.query("UPDATE users SET nickname = 'Wren' WHERE id = $1", [other])
			for (const [author, swaps] of [
				[proposer, 5],
				[other, 10],
			] as const) {
				const patch = await propose(lrc(swapWords(LRC, swaps)), author)
				await approveRevision(db.env, lyricId, patch.id, owner, "web")
			}
			await db.pool.query(
				"UPDATE lyric_revisions SET created_at = 1700000000 WHERE author_id = $1 AND lyrics_id = $2",
				[proposer, lyricId]
			)
			await save(lrc(swapWords(LRC, 2)))
			await propose(lrc(swapWords(LRC, 1)))

			const bar = await getRevisionBar(db.env.DB, { id: lyricId, created_at: 1700000000 })
			expect(bar.editors).toEqual([
				{ keyId: "f".repeat(64), displayName: "Wren", avatarUrl: null },
				{ keyId: "b".repeat(64), displayName: expect.any(String), avatarUrl: null },
			])
		})

		it("credits no banned author and sends no editors when only the owner edited", async () => {
			expect(
				await getRevisionBar(db.env.DB, { id: lyricId, created_at: 1700000000 })
			).not.toHaveProperty("editors")
			await save(lrc(swapWords(LRC, 2)))
			const patch = await propose(lrc(swapWords(LRC, 5)))
			await approveRevision(db.env, lyricId, patch.id, owner, "web")
			await db.pool.query("UPDATE users SET banned_at = 1700000000 WHERE id = $1", [proposer])
			expect(
				await getRevisionBar(db.env.DB, { id: lyricId, created_at: 1700000000 })
			).not.toHaveProperty("editors")
		})

		it("regression: one proposer using up their suggestions on a lyric leaves others room", async () => {
			for (let i = 1; i <= config.revisions.patchesPerLyricPerWindow; i++) {
				await propose(lrc(swapWords(LRC, i)))
				await withdrawPending(db.env, lyricId, proposer)
			}
			expect(await saveRevision(db.env, lyricId, proposer, lrc(swapWords(LRC, 9)))).toEqual({
				ok: false,
				reason: "rate_limited",
			})
			const another = await seedProposer("f".repeat(64))
			expect(await propose(lrc(swapWords(LRC, 9)), another)).toMatchObject({ status: "pending" })
		})

		describe("notifications", () => {
			const inbox = async (userId: number) =>
				(
					await db.pool.query(
						"SELECT kind, actor_id, ref_id FROM notifications WHERE user_id = $1 ORDER BY id",
						[userId]
					)
				).rows

			it("tells the owner about a new suggestion and the proposer about the owner's decision", async () => {
				const patch = await propose(lrc(swapWords(LRC, 1)))
				expect(await inbox(owner)).toEqual([
					{ kind: "suggestion_new", actor_id: proposer, ref_id: String(patch.id) },
				])
				await approveRevision(db.env, lyricId, patch.id, owner, "web")
				expect(await inbox(proposer)).toEqual([
					{ kind: "suggestion_approved", actor_id: owner, ref_id: String(patch.id) },
				])
			})

			it("tells the proposer about a rejection with the note, and the owner when the council decided", async () => {
				const council = await seedCouncilMember(db, "c".repeat(64))
				const patch = await propose(lrc(swapWords(LRC, 1)))
				await backdate(patch.id)
				await rejectRevision(db.env, lyricId, patch.id, council, "timing was right", "web")
				const { rows } = await db.pool.query(
					"SELECT user_id, kind, actor_id, data FROM notifications WHERE kind <> 'suggestion_new' ORDER BY user_id"
				)
				expect(rows).toEqual(
					expect.arrayContaining([
						{
							user_id: proposer,
							kind: "suggestion_rejected",
							actor_id: null,
							data: expect.objectContaining({ note: "timing was right" }),
						},
						{
							user_id: owner,
							kind: "suggestion_council_decided",
							actor_id: proposer,
							data: expect.objectContaining({ outcome: "rejected" }),
						},
					])
				)
			})

			it("regression: tells the proposer about a council decision on a lyric with no owner", async () => {
				await db.pool.query("UPDATE lyrics SET submitter_id = NULL WHERE id = $1", [lyricId])
				const council = await seedCouncilMember(db, "c".repeat(64))
				const patch = await propose(lrc(swapWords(LRC, 1)))
				await rejectRevision(db.env, lyricId, patch.id, council, null, "web")
				expect(await inbox(proposer)).toEqual([
					{ kind: "suggestion_rejected", actor_id: null, ref_id: String(patch.id) },
				])
			})

			it("never notifies people about their own actions", async () => {
				await save(lrc(swapWords(LRC, 2)))
				expect(await inbox(owner)).toEqual([])
			})

			it("hides a suggestion's items once it is withdrawn or superseded", async () => {
				await propose(lrc(swapWords(LRC, 1)))
				await save(lrc(swapWords(LRC, 3)))
				expect((await listNotifications(db.env.DB, owner)).items).toEqual([])
			})

			it("keeps a waiting suggestion past the window and counts unread until seen", async () => {
				const patch = await propose(lrc(swapWords(LRC, 1)))
				await db.pool.query("UPDATE notifications SET created_at = created_at - $1", [
					config.notifications.windowSec + 60,
				])
				const first = await listNotifications(db.env.DB, owner)
				expect(first.items.map((i) => i.refId)).toEqual([patch.id])
				await db.pool.query(
					"UPDATE notifications SET created_at = EXTRACT(EPOCH FROM NOW())::INTEGER"
				)
				expect(await unreadCount(db.env.DB, owner)).toBe(1)
				await markSeen(db.env.DB, owner)
				expect(await unreadCount(db.env.DB, owner)).toBe(0)
			})

			it("queues Discord DMs only for opted-in, linked users until acked", async () => {
				await db.pool.query("DELETE FROM discord_links WHERE key_id = ANY($1)", [
					[OWNER_KEY, "b".repeat(64)],
				])
				await db.pool.query(
					"INSERT INTO discord_links (discord_id, key_id) VALUES ('123456789012345678', $1), ('876543210987654321', $2)",
					[OWNER_KEY, "b".repeat(64)]
				)
				await db.pool.query("UPDATE users SET notify_discord = TRUE WHERE id = $1", [owner])
				const patch = await propose(lrc(swapWords(LRC, 1)))
				await approveRevision(db.env, lyricId, patch.id, owner, "web")

				const queued = await discordQueue(db.env.DB)
				expect(queued.map((n) => [n.kind, n.discordId])).toEqual([
					["suggestion_new", "123456789012345678"],
				])
				expect(await ackDiscord(db.env.DB, [queued[0].id])).toBe(1)
				expect(await discordQueue(db.env.DB)).toEqual([])
			})

			it("reminds the owner once, a day before the window ends, and never after a decision", async () => {
				const intoLeadWindow = (id: number) =>
					db.pool.query("UPDATE lyric_revisions SET created_at = $2 WHERE id = $1", [
						id,
						Math.floor(Date.now() / 1000) - config.revisions.ownerDecisionSec + 3600,
					])
				const deadlines = async () =>
					(await inbox(owner))
						.filter((n) => n.kind === "suggestion_deadline")
						.map((n) => Number(n.ref_id))

				const waiting = await propose(lrc(swapWords(LRC, 1)))
				await intoLeadWindow(waiting.id)
				await queueOwnerReminders(db.env)
				await queueOwnerReminders(db.env)
				expect(await deadlines()).toEqual([waiting.id])

				await rejectRevision(db.env, lyricId, waiting.id, owner, null, "web")
				const decided = await propose(lrc(swapWords(LRC, 2)))
				await intoLeadWindow(decided.id)
				await rejectRevision(db.env, lyricId, decided.id, owner, null, "web")
				await queueOwnerReminders(db.env)
				expect(await deadlines()).toEqual([waiting.id])
			})
		})
	})

	describe("regressions", () => {
		it("regression: salami slicing ends in review because every slice is measured against the anchor", async () => {
			expect((await save(lrc(swapWords(LRC, 5)))).status).toBe("live")
			expect((await save(lrc(swapWords(LRC, 10)))).status).toBe("live")
			const third = await save(lrc(swapWords(LRC, 15)))
			expect(third).toMatchObject({ status: "pending", pendingReason: "large_text_drift" })
		})

		it("regression: sitting just under the limit leaves no room for the next edit", async () => {
			expect((await save(lrc(swapWords(LRC, 14)))).status).toBe("live")
			expect((await save(lrc(swapWords(LRC, 15)))).status).toBe("pending")
		})

		it("regression: A to B to A goes live with zero drift", async () => {
			await save(lrc(swapWords(LRC, 10)))
			const back = await save(lrc(LRC))
			expect(back).toMatchObject({ status: "live", textDrift: 0 })
		})

		it("regression: a uniform offset on TTML counts as zero timing drift", async () => {
			const ttmlOwner = await seedUser(db, "e".repeat(64))
			const ttmlLyric = await seedLyric(db, ttmlOwner, {
				lyrics: TTML,
				format: "ttml",
				videoId: "ttmlvideo01",
			})
			const result = await saveRevision(db.env, ttmlLyric, ttmlOwner, {
				lyrics: shiftTtml(TTML, 2),
				format: "ttml",
			})
			expect(result).toMatchObject({ ok: true, revision: { status: "live", timingDrift: 0 } })
		})
	})

	describe("invariants", () => {
		it("serializes concurrent saves into consecutive revisions with one live", async () => {
			const results = await Promise.all([
				saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1))),
				saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 2))),
			])
			expect(results.every((r) => r.ok)).toBe(true)
			expect(await statuses()).toEqual([
				{ rev_no: 1, status: "past" },
				{ rev_no: 2, status: "past" },
				{ rev_no: 3, status: "live" },
			])
			await expectInvariants()
		})

		it("lets only one of two concurrent saves take the last daily slot", async () => {
			await insertHistory(lyricId, owner, 4, Math.floor(Date.now() / 1000))
			const results = await Promise.all([
				saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 1))),
				saveRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 2))),
			])
			expect(results.filter((r) => r.ok)).toHaveLength(1)
			expect(results.filter((r) => !r.ok && r.reason === "rate_limited")).toHaveLength(1)
		})

		it("never changes votes or scores", async () => {
			const voter = await seedUser(db, "f".repeat(64))
			const council = await seedCouncilMember(db, "c".repeat(64))
			await db.pool.query(
				"INSERT INTO votes (lyrics_id, user_id, vote) VALUES ($1, $2, 1), ($1, $3, -1)",
				[lyricId, voter, council]
			)
			await db.pool.query(
				`UPDATE lyrics SET score = 3, upvotes = 4, downvotes = 1, effective_score = 2.5,
					vote_count = 5, confidence = 'medium' WHERE id = $1`,
				[lyricId]
			)
			const snapshot = async () =>
				(
					await db.pool.query(
						`SELECT score, upvotes, downvotes, effective_score, vote_count, confidence,
							(SELECT count(*)::int FROM votes WHERE lyrics_id = $1) AS votes
						 FROM lyrics WHERE id = $1`,
						[lyricId]
					)
				).rows[0]
			const before = await snapshot()

			await save(lrc(swapWords(LRC, 2)))
			const pending = await save(lrc(swapWords(LRC, 15)))
			await approveRevision(db.env, lyricId, pending.id, council, "discord")
			await revertToRevision(db.env, lyricId, owner, await revisionId(1))

			expect(await snapshot()).toEqual(before)
		})

		it("preview predicts exactly what save does", async () => {
			const moved = new Set([1, 4, 7, 10, 13])
			const inputs = [
				lrc(swapWords(LRC, 3)),
				lrc(swapWords(LRC, 15)),
				lrc(shiftLrc(LRC, (i) => (moved.has(i) ? 2500 : 0))),
				lrc(
					shiftLrc(LRC, () => -800),
					{ language: "es" }
				),
			]
			for (const [index, input] of inputs.entries()) {
				const id = await seedLyric(db, owner, {
					lyrics: LRC,
					format: "lrc",
					videoId: `preview${index}`,
				})
				const preview = await previewRevision(db.env, id, owner, input)
				const saved = await saveRevision(db.env, id, owner, input)
				if (!preview.ok || !saved.ok) throw new Error("preview or save failed")
				expect(saved.revision.status).toBe(preview.preview.outcome.goesLive ? "live" : "pending")
				expect(saved.revision.pendingReason).toBe(preview.preview.outcome.reason)
				expect(saved.revision.textDrift).toBeCloseTo(preview.preview.drift.text, 10)
				expect(saved.revision.timingDrift).toBeCloseTo(preview.preview.drift.timing, 10)
			}
		})

		it("preview saves nothing", async () => {
			await previewRevision(db.env, lyricId, owner, lrc(swapWords(LRC, 15)))
			expect(await statuses()).toEqual([{ rev_no: 1, status: "live" }])
		})
	})

	describe("preview diff", () => {
		const SPANISH_TTML = withTranslation(TTML, "es", AMAZING_GRACE_SPANISH)
		const lrcLines = (lyrics: string) => extractComparableLines(lyrics, "lrc")
		const changeRows = (rows: DiffRow[]) =>
			rows.filter((row) => row.kind !== "same" && row.kind !== "gap")
		const fieldRows = (rows: DiffRow[]) => rows.filter((row) => row.kind === "field")
		const seal = (id: number) =>
			db.pool.query(
				"UPDATE lyrics SET committee_approved_at = 1700000000, committee_approved_by = $2 WHERE id = $1",
				[id, owner]
			)
		let albumLyric: number

		beforeEach(async () => {
			albumLyric = await seedLyric(db, owner, {
				lyrics: LRC,
				format: "lrc",
				videoId: "albumdiff01",
				album: "Hymns of Grace",
			})
		})

		async function preview(input: RevisionInput, id = lyricId) {
			const result = await previewRevision(db.env, id, owner, input)
			if (!result.ok) throw new Error(result.reason)
			return result.preview
		}

		it("diffs a lyric edit with the same rows as the history diff", async () => {
			const { diff } = await preview(lrc(swapWords(LRC, 1)))
			expect(diff).toEqual({
				rows: buildDiffRows(lrcLines(LRC), lrcLines(swapWords(LRC, 1))),
				againstRevNo: 1,
			})
			expect(changeRows(diff.rows)).toEqual([expect.objectContaining({ kind: "word", lineNo: 1 })])
		})

		it("appends an album row after the lyric rows for an album-only edit", async () => {
			const { diff } = await preview(lrc(LRC, { album: "  Sacred Songs  " }), albumLyric)
			expect(diff.rows).toEqual([
				{ kind: "gap", count: 16 },
				{ kind: "field", field: "album", before: "Hymns of Grace", after: "Sacred Songs" },
			])
		})

		it("lists language then ISRC rows with the ISRC the save would store", async () => {
			const { diff } = await preview(lrc(LRC, { language: "es", isrc: "us-rc1-76-07839" }))
			expect(fieldRows(diff.rows)).toEqual([
				{ kind: "field", field: "language", before: "en", after: "es" },
				{ kind: "field", field: "isrc", before: null, after: "USRC17607839" },
			])
		})

		it("shows a cleared album with a null after", async () => {
			const { diff } = await preview(lrc(LRC, { album: null }), albumLyric)
			expect(fieldRows(diff.rows)).toEqual([
				{ kind: "field", field: "album", before: "Hymns of Grace", after: null },
			])
		})

		it("returns no rows when nothing changed", async () => {
			const result = await preview(lrc(LRC))
			expect(result.noChanges).toBe(true)
			expect(result.diff).toEqual({ rows: [], againstRevNo: 1 })
		})

		it("shows no timing row for lines moved under 100 ms", async () => {
			const result = await preview(lrc(shiftLrc(LRC, () => 50)))
			expect(result.noChanges).toBe(false)
			expect(result.diff.rows).toEqual([{ kind: "gap", count: 16 }])
		})

		it("shows a timing row for a line moved by 100 ms", async () => {
			const { diff } = await preview(lrc(shiftLrc(LRC, (i) => (i === 0 ? 100 : 0))))
			expect(changeRows(diff.rows)).toEqual([
				expect.objectContaining({ kind: "timing", lineNo: 1, deltaMs: 100 }),
			])
		})

		it("orders body rows, then head rows, then field rows", async () => {
			const ttmlLyric = await seedLyric(db, owner, {
				lyrics: SPANISH_TTML,
				format: "ttml",
				videoId: "ttmldiff001",
			})
			const edited = swapWords(
				withTranslation(
					TTML,
					"es",
					AMAZING_GRACE_SPANISH.map((line, i) => (i === 1 ? "Que salvó a un alma como yo" : line))
				),
				1
			)
			const { diff } = await preview(
				{ lyrics: edited, format: "ttml", language: "es", album: "Sacred Songs" },
				ttmlLyric
			)
			const changed = changeRows(diff.rows)
			expect(changed.map((row) => [row.kind, "head" in row, "field" in row && row.field])).toEqual([
				["word", false, false],
				["word", true, false],
				["field", false, "language"],
				["field", false, "album"],
			])
			expect(diff.rows.slice(-2)).toEqual([
				{ kind: "field", field: "language", before: "en", after: "es" },
				{ kind: "field", field: "album", before: null, after: "Sacred Songs" },
			])
		})

		describe("against which revision", () => {
			it("reports the same revision for drift and diff when the anchor is live", async () => {
				const result = await preview(lrc(swapWords(LRC, 1)))
				expect(result.drift.anchorRevNo).toBe(1)
				expect(result.diff.againstRevNo).toBe(1)
			})

			it("reports the older anchor for drift after a live edit", async () => {
				await save(lrc(swapWords(LRC, 1)))
				const result = await preview(lrc(swapWords(LRC, 2)))
				expect(result.drift.anchorRevNo).toBe(1)
				expect(result.diff.againstRevNo).toBe(2)
			})

			it("reports the live anchor for drift while a revision is pending", async () => {
				await seal(lyricId)
				await save(lrc(swapWords(LRC, 1)))
				const result = await preview(lrc(swapWords(LRC, 2)))
				expect(result.drift.anchorRevNo).toBe(1)
				expect(result.diff.againstRevNo).toBe(1)
			})

			it("reports the anchor for drift even when the lyrics do not parse", async () => {
				await save(lrc(swapWords(LRC, 1)))
				const result = await preview({ lyrics: "<tt><body><div><p>unclosed", format: "ttml" })
				expect(result.drift.anchorRevNo).toBe(1)
			})

			it("compares against the live revision, not the drift anchor, after a live edit", async () => {
				expect((await save(lrc(swapWords(LRC, 1)))).status).toBe("live")
				const { diff } = await preview(lrc(swapWords(LRC, 2)))
				expect(diff.againstRevNo).toBe(2)
				expect(changeRows(diff.rows)).toEqual([
					expect.objectContaining({ kind: "word", lineNo: 2 }),
				])
			})

			it("keeps drift measured against the anchor while the rows compare against live", async () => {
				await save(lrc(swapWords(LRC, 1)))
				const result = await preview(lrc(swapWords(LRC, 2)))
				expect(result.drift.text).toBeCloseTo(2 / 98, 10)
				expect(changeRows(result.diff.rows)).toHaveLength(1)
			})

			it("shows no field row for a value an earlier live edit already set", async () => {
				await save(lrc(swapWords(LRC, 1), { language: "es" }))
				const { diff } = await preview(lrc(swapWords(LRC, 2), { language: "es" }))
				expect(fieldRows(diff.rows)).toEqual([])
			})

			it("measures against the approved revision once the council approves it", async () => {
				await seal(lyricId)
				const council = await seedCouncilMember(db, "c".repeat(64))
				const pending = await save(lrc(swapWords(LRC, 1)))
				await approveRevision(db.env, lyricId, pending.id, council, "discord")
				const { diff } = await preview(lrc(swapWords(LRC, 2)))
				expect(diff.againstRevNo).toBe(2)
				expect(changeRows(diff.rows)).toEqual([
					expect.objectContaining({ kind: "word", lineNo: 2 }),
				])
			})

			it("ignores a pending revision", async () => {
				await seal(lyricId)
				expect((await save(lrc(swapWords(LRC, 1)))).status).toBe("pending")
				const { diff } = await preview(lrc(swapWords(LRC, 2)))
				expect(diff.againstRevNo).toBe(1)
				expect(changeRows(diff.rows)).toHaveLength(2)
			})

			it("reads the lyric's album when the live revision was written without one", async () => {
				await db.pool.query(
					"UPDATE lyric_revisions SET album = NULL, album_known = FALSE WHERE lyrics_id = $1",
					[albumLyric]
				)
				const { diff } = await preview(lrc(LRC, { album: "Sacred Songs" }), albumLyric)
				expect(fieldRows(diff.rows)).toEqual([
					{ kind: "field", field: "album", before: "Hymns of Grace", after: "Sacred Songs" },
				])
			})
		})

		describe("edge cases", () => {
			it("returns only field rows when the lyrics do not parse", async () => {
				const result = await preview(
					{ lyrics: "<tt><body><div><p>unclosed", format: "ttml", album: "Sacred Songs" },
					albumLyric
				)
				expect(result.checks[0].status).toBe("bad")
				expect(result.diff).toEqual({
					rows: [
						{ kind: "field", field: "album", before: "Hymns of Grace", after: "Sacred Songs" },
					],
					againstRevNo: 1,
				})
			})

			it("returns no rows when the lyrics do not parse and no field changed", async () => {
				const { diff } = await preview({ lyrics: "<tt><body><div><p>unclosed", format: "ttml" })
				expect(diff.rows).toEqual([])
			})

			it("keeps a field left out of the body out of the rows", async () => {
				await save(lrc(LRC, { isrc: "USRC17607839" }))
				const { diff } = await preview({ lyrics: swapWords(LRC, 1), format: "lrc" })
				expect(fieldRows(diff.rows)).toEqual([])
			})

			it("keeps unicode album names intact", async () => {
				const { diff } = await preview(
					lrc(LRC, { album: "今すぐ輪廻 (Beyoncé Remix)" }),
					albumLyric
				)
				expect(fieldRows(diff.rows)).toEqual([
					{
						kind: "field",
						field: "album",
						before: "Hymns of Grace",
						after: "今すぐ輪廻 (Beyoncé Remix)",
					},
				])
			})
		})

		describe("error paths", () => {
			it("leaves out a row for an invalid ISRC but keeps the other rows", async () => {
				const result = await preview(lrc(swapWords(LRC, 1), { language: "es", isrc: "nope" }))
				expect(result.checks.find((check) => check.field === "isrc")?.status).toBe("bad")
				expect(changeRows(result.diff.rows)).toEqual([
					expect.objectContaining({ kind: "word", lineNo: 1 }),
					{ kind: "field", field: "language", before: "en", after: "es" },
				])
			})

			it("leaves out a row for a language that is not on the list", async () => {
				const { diff } = await preview(lrc(LRC, { language: "klingon" }))
				expect(fieldRows(diff.rows)).toEqual([])
			})

			it("leaves out a row for an album over the length limit", async () => {
				const long = "x".repeat(config.validation.album.maxLength + 1)
				const { diff } = await preview(lrc(LRC, { album: long }), albumLyric)
				expect(fieldRows(diff.rows)).toEqual([])
			})
		})

		describe("regressions", () => {
			it("regression: returns no rows for a no-op edit while the anchor is behind the live revision", async () => {
				await save(lrc(swapWords(LRC, 1)))
				const result = await preview(lrc(swapWords(LRC, 1)))
				expect(result.noChanges).toBe(true)
				expect(result.diff.rows).toEqual([])
			})
		})

		describe("invariants", () => {
			it("shows the rows the history diff shows once the edit is saved after a live edit", async () => {
				await save(lrc(swapWords(LRC, 1), { isrc: "USRC17607839" }))
				const input = lrc(swapWords(LRC, 2), { language: "es" })
				const { diff } = await preview(input)
				const saved = await save(input)
				expect(await diffRevisions(db.env, lyricId, saved.id, null)).toEqual(diff)
			})

			it("shows the same field rows the history diff shows once the edit is saved", async () => {
				const input = lrc(swapWords(LRC, 1), { language: "es", isrc: "USRC17607839" })
				const { diff } = await preview(input)
				const saved = await save(input)
				const history = await diffRevisions(db.env, lyricId, saved.id, null)
				expect(history?.rows).toEqual(diff.rows)
				expect(history?.againstRevNo).toBe(diff.againstRevNo)
			})

			it("never reports a change row when noChanges is true", async () => {
				await save(lrc(LRC, { isrc: "USRC17607839" }))
				for (const input of [
					lrc(LRC, { isrc: "USRC17607839" }),
					{ lyrics: LRC, format: "lrc" as const },
				]) {
					const result = await preview(input)
					expect(result.noChanges).toBe(true)
					expect(result.diff.rows).toEqual([])
				}
			})
		})
	})

	describe("history, diff, and the council queue", () => {
		it("lists revisions newest first with the anchor marked", async () => {
			await save(lrc(swapWords(LRC, 1)))
			const revisions = await listRevisions(db.env, lyricId)
			expect(revisions?.map((r) => [r.revNo, r.status, r.isAnchor])).toEqual([
				[2, "live", false],
				[1, "past", true],
			])
		})

		it("diffs a revision against the previously live one by default", async () => {
			const revision = await save(lrc(swapWords(LRC, 1)))
			const diff = await diffRevisions(db.env, lyricId, revision.id, null)
			expect(diff?.againstRevNo).toBe(1)
			expect(diff?.rows.find((row) => row.kind === "word")).toMatchObject({
				kind: "word",
				lineNo: 1,
			})
		})

		it("diffs a pending revision against the live one, skipping superseded saves", async () => {
			await save(lrc(swapWords(LRC, 15)))
			const latest = await save(lrc(swapWords(LRC, 16)))
			expect((await diffRevisions(db.env, lyricId, latest.id, null))?.againstRevNo).toBe(1)
		})

		it("diffs against an explicit revision", async () => {
			await save(lrc(swapWords(LRC, 1)))
			const third = await save(lrc(swapWords(LRC, 2)))
			const diff = await diffRevisions(db.env, lyricId, third.id, await revisionId(1))
			expect(diff?.againstRevNo).toBe(1)
			expect(diff?.rows.filter((row) => row.kind === "word")).toHaveLength(2)
		})

		describe("field rows", () => {
			const fieldRows = (rows: DiffRow[] | undefined) => rows?.filter((row) => row.kind === "field")

			it("appends language and ISRC rows after the lyric rows", async () => {
				const revision = await save(
					lrc(swapWords(LRC, 1), { language: "es", isrc: "USRC17607839" })
				)
				const diff = await diffRevisions(db.env, lyricId, revision.id, null)
				expect(diff?.rows.slice(-2)).toEqual([
					{ kind: "field", field: "language", before: "en", after: "es" },
					{ kind: "field", field: "isrc", before: null, after: "USRC17607839" },
				])
			})

			it("emits no field rows when the metadata is the same", async () => {
				const revision = await save(lrc(swapWords(LRC, 1)))
				expect(fieldRows((await diffRevisions(db.env, lyricId, revision.id, null))?.rows)).toEqual(
					[]
				)
			})

			it("emits an album row when both revisions record their album", async () => {
				const revision = await save(lrc(LRC, { album: "Sacred Songs" }))
				expect(fieldRows((await diffRevisions(db.env, lyricId, revision.id, null))?.rows)).toEqual([
					{ kind: "field", field: "album", before: null, after: "Sacred Songs" },
				])
			})

			it("regression: emits the album row for an album change after a lyrics-only edit", async () => {
				await save(lrc(swapWords(LRC, 1)))
				const albumEdit = await save(lrc(swapWords(LRC, 1), { album: "Sacred Songs" }))
				expect(fieldRows((await diffRevisions(db.env, lyricId, albumEdit.id, null))?.rows)).toEqual(
					[{ kind: "field", field: "album", before: null, after: "Sacred Songs" }]
				)
			})

			it("emits a row for a field cleared between revisions", async () => {
				await save(lrc(LRC, { isrc: "USRC17607839" }))
				const cleared = await save(lrc(LRC, { isrc: null }))
				expect(fieldRows((await diffRevisions(db.env, lyricId, cleared.id, null))?.rows)).toEqual([
					{ kind: "field", field: "isrc", before: "USRC17607839", after: null },
				])
			})

			it("emits no album row when either revision was written without an album", async () => {
				const revision = await save(lrc(LRC, { album: "Sacred Songs" }))
				await db.pool.query(
					"UPDATE lyric_revisions SET album = NULL, album_known = FALSE WHERE id = $1",
					[await revisionId(1)]
				)
				expect(fieldRows((await diffRevisions(db.env, lyricId, revision.id, null))?.rows)).toEqual(
					[]
				)
			})

			it("diffs field rows against an explicit revision", async () => {
				await save(lrc(LRC, { language: "es" }))
				const third = await save(lrc(LRC, { language: "fr" }))
				expect(
					fieldRows((await diffRevisions(db.env, lyricId, third.id, await revisionId(1)))?.rows)
				).toEqual([{ kind: "field", field: "language", before: "en", after: "fr" }])
			})
		})

		describe("edge cases", () => {
			it("returns no rows and no comparison for rev 1", async () => {
				expect(await diffRevisions(db.env, lyricId, await revisionId(1), null)).toEqual({
					rows: [],
					againstRevNo: null,
				})
			})

			it("returns null for an explicit revision from another lyric", async () => {
				expect(await diffRevisions(db.env, lyricId, await revisionId(1), 999_999)).toBeNull()
			})
		})

		it("builds a queue card with a unified diff against the live revision", async () => {
			const pending = await save(lrc(swapWords(LRC, 15)))
			const [card] = await listPendingCards(db.env)
			expect(card).toMatchObject({
				lyricsId: lyricId,
				revisionId: pending.id,
				revNo: 2,
				liveRevNo: 1,
				videoId: HOME_VIDEO,
				song: "Amazing Grace",
				artist: "Traditional",
				format: "lrc",
				pendingReason: "large_text_drift",
				jevProbability: null,
				authorKeyId: OWNER_KEY,
			})
			expect(card.diffFull).toContain("--- rev 1")
			expect(card.diffPreview.split("\n")).toHaveLength(6)
			expect(card.diffPreview).toContain("-[00:12.00] Amazing grace! How sweet the sound")
		})

		describe("regressions", () => {
			const jittered = (lyrics: string) => shiftLrc(lyrics, () => 50)
			const changedLines = (before: string, after: string) => {
				const a = before.split("\n")
				return after.split("\n").filter((line, i) => line !== a[i]).length
			}

			it("regression: a diff shows no timing rows for lines moved under the minimum", async () => {
				const revision = await save(lrc(jittered(swapWords(LRC, 1))))
				const diff = await diffRevisions(db.env, lyricId, revision.id, null)
				expect(diff?.rows.filter((row) => row.kind !== "same" && row.kind !== "gap")).toEqual([
					expect.objectContaining({ kind: "word", lineNo: 1 }),
				])
			})

			it("regression: a queue card lists only lines whose text changed when the rest moved under the minimum", async () => {
				await save(lrc(jittered(swapWords(LRC, 15))))
				const [card] = await listPendingCards(db.env)
				const added = card.diffFull.split("\n").filter((line) => /^\+[^+]/.test(line))
				expect(added).toHaveLength(changedLines(LRC, swapWords(LRC, 15)))
				expect(added[0]).toBe("+[00:12.05] Amazing grace! How soft the sound")
			})
		})

		it("leaves deleted lyrics out of the queue", async () => {
			await save(lrc(swapWords(LRC, 15)))
			await db.pool.query(
				"UPDATE lyrics SET deleted_at = 1700000000, deleted_by_user_id = $2, deleted_by_role = 'submitter' WHERE id = $1",
				[lyricId, owner]
			)
			expect(await listPendingCards(db.env)).toEqual([])
		})

		it("stores the content hash of what was saved", async () => {
			const edited = swapWords(LRC, 1)
			const revision = await save(lrc(edited))
			const { rows } = await db.pool.query(
				"SELECT content_hash FROM lyric_revisions WHERE id = $1",
				[revision.id]
			)
			expect(rows[0].content_hash).toBe(sha256Hex(edited))
		})
	})

	describe("council rejection lapse", () => {
		let council: number

		beforeEach(async () => {
			council = await seedCouncilMember(db, "c".repeat(64))
			await db.pool.query("UPDATE lyrics SET effective_score = 1 WHERE id = $1", [lyricId])
		})

		async function reject(
			note = "Second verse runs 400 ms late.",
			by: number = council
		): Promise<number> {
			const result = await rejectLyric(db.env, lyricId, by, { note, source: "web" })
			if (!result.ok) throw new Error(`reject failed: ${result.reason}`)
			return result.rejectionId
		}

		async function rejections() {
			const { rows } = await db.pool.query(
				`SELECT rejected_by, note, revoked_at, revoke_reason FROM rejections
				 WHERE lyrics_id = $1 ORDER BY id`,
				[lyricId]
			)
			return rows
		}

		const sealable = async () =>
			(await getSealableVariants(db.env, HOME_VIDEO)).map((row) => row.id)

		const events = async () =>
			(await listCouncilEvents(db.env, { includeBookmarks: false, limit: 50 })).events.map((e) => [
				e.kind,
				e.undone,
				e.active,
			])

		describe("happy paths", () => {
			it("lapses the rejection when a saved edit changes the lyrics and goes live", async () => {
				await reject()
				expect(await sealable()).toEqual([])

				const revision = await save(lrc(swapWords(LRC, 2)))

				expect(revision.status).toBe("live")
				expect(await rejections()).toEqual([
					expect.objectContaining({ revoked_at: expect.any(Number), revoke_reason: "edited" }),
				])
				expect(await sealable()).toEqual([lyricId])
			})

			it("lets the council reject the edited lyric again", async () => {
				await reject()
				await save(lrc(swapWords(LRC, 2)))

				await reject("Still late in the second verse.")

				expect(await sealable()).toEqual([])
				expect((await rejections()).map((r) => [r.note, r.revoke_reason])).toEqual([
					["Second verse runs 400 ms late.", "edited"],
					["Still late in the second verse.", null],
				])
			})

			it("lapses the rejection when the council approves a pending edit that changes the lyrics", async () => {
				await reject()
				const pending = await save(lrc(swapWords(LRC, 15)))
				expect(pending.status).toBe("pending")
				expect((await rejections())[0].revoked_at).toBeNull()

				const approved = await approveRevision(db.env, lyricId, pending.id, council, "web")

				expect(approved.ok).toBe(true)
				expect((await rejections())[0].revoke_reason).toBe("edited")
				expect(await sealable()).toEqual([lyricId])
			})

			it("lapses the rejection for a timing-only edit", async () => {
				await reject()

				const revision = await save(lrc(shiftLrc(LRC, () => 1500)))

				expect(revision.status).toBe("live")
				expect((await rejections())[0].revoke_reason).toBe("edited")
				expect(await sealable()).toEqual([lyricId])
			})

			it("counts a revert to different lyrics as an edit", async () => {
				await save(lrc(swapWords(LRC, 2)))
				await reject()

				const reverted = await revertToRevision(db.env, lyricId, owner, await revisionId(1))

				expect(reverted.ok).toBe(true)
				expect((await rejections())[0].revoke_reason).toBe("edited")
				expect(await sealable()).toEqual([lyricId])
			})
		})

		describe("edge cases", () => {
			it("keeps the rejection for a metadata-only edit", async () => {
				await reject()

				const revision = await save(lrc(LRC, { language: "es", isrc: "USRC17607839" }))

				expect(revision.status).toBe("live")
				expect(await rejections()).toEqual([
					expect.objectContaining({ revoked_at: null, revoke_reason: null }),
				])
				expect(await sealable()).toEqual([])
			})

			it("keeps the rejection for a whitespace-only edit", async () => {
				await reject()

				const revision = await save(lrc(`${LRC.replace("wretch", "wretch   ")}\n\n`))

				expect(revision.status).toBe("live")
				expect((await rejections())[0].revoked_at).toBeNull()
				expect(await sealable()).toEqual([])
			})

			it("keeps the rejection for timing moves under the visible minimum", async () => {
				await reject()
				const revision = await save(lrc(shiftLrc(LRC, () => 50)))
				expect(revision.status).toBe("live")
				expect((await rejections())[0].revoked_at).toBeNull()
			})

			it("keeps the rejection for an album-only edit", async () => {
				await reject()
				await save(lrc(LRC, { album: "Hymns of Faith" }))
				expect((await rejections())[0].revoked_at).toBeNull()
			})

			it("keeps the rejection while a text edit waits for review", async () => {
				await reject()
				await save(lrc(swapWords(LRC, 15)))
				expect((await rejections())[0].revoked_at).toBeNull()
				expect(await sealable()).toEqual([])
			})

			it("changes nothing for a lyric without a rejection", async () => {
				await save(lrc(swapWords(LRC, 2)))
				expect(await rejections()).toEqual([])
				expect(await sealable()).toEqual([lyricId])
			})

			it("leaves an already revoked rejection untouched", async () => {
				await reject()
				expect(await undoRejection(db.env, lyricId, council, "web", null)).toEqual({ ok: true })
				await db.pool.query("UPDATE rejections SET revoked_at = 1700000000 WHERE lyrics_id = $1", [
					lyricId,
				])

				await save(lrc(swapWords(LRC, 2)))

				expect(await rejections()).toEqual([
					expect.objectContaining({ revoked_at: 1700000000, revoke_reason: "undo" }),
				])
			})
		})

		describe("invariants", () => {
			it("keeps the rejection row as history", async () => {
				await reject()
				await save(lrc(swapWords(LRC, 2)))
				expect(await rejections()).toEqual([
					expect.objectContaining({
						rejected_by: council,
						note: "Second verse runs 400 ms late.",
						revoke_reason: "edited",
					}),
				])
			})

			it("writes no council event and leaves the rejection not undone", async () => {
				await reject()
				await save(lrc(swapWords(LRC, 2)))
				expect(await events()).toEqual([["reject", false, false]])
			})

			it("stamps the lapse with the app clock", async () => {
				await reject()
				const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000)
				try {
					await save(lrc(swapWords(LRC, 2)))
				} finally {
					clock.mockRestore()
				}
				expect((await rejections())[0].revoked_at).toBe(1_800_000_000)
			})

			it("writes only the approval event when a council approval lapses it", async () => {
				await reject()
				const pending = await save(lrc(swapWords(LRC, 15)))
				await approveRevision(db.env, lyricId, pending.id, council, "web")
				expect(await events()).toEqual([
					["edit_approve", false, false],
					["reject", false, false],
				])
			})
		})

		describe("regressions", () => {
			it("regression: a rejected lyric returns to the seal queue after its submitter fixes the lyrics", async () => {
				await reject()
				const queued = async () =>
					(await getSealCandidates(db.env, { limit: 25, sort: "top-rated" })).map((r) => r.id)
				expect(await queued()).toEqual([])

				await save(lrc(swapWords(LRC, 2)))

				expect(await queued()).toEqual([lyricId])
			})

			it("regression: undoing the first rejection after a lapse and a re-rejection leaves the second active", async () => {
				const leo = await seedCouncilMember(db, "d".repeat(64))
				const first = await reject()
				await save(lrc(swapWords(LRC, 2)))
				await reject("Still late in the second verse.", leo)
				const { events: log } = await listCouncilEvents(db.env, {
					includeBookmarks: false,
					limit: 50,
				})
				const firstEvent = log.find((e) => e.kind === "reject" && e.refId === first)

				expect(firstEvent).toMatchObject({ active: false, undone: false })
				expect(await undoRejection(db.env, lyricId, council, "web", firstEvent!.refId)).toEqual({
					ok: false,
					reason: "not_found",
				})
				expect(await rejections()).toEqual([
					expect.objectContaining({ rejected_by: council, revoke_reason: "edited" }),
					expect.objectContaining({ rejected_by: leo, revoked_at: null, revoke_reason: null }),
				])
				expect(await events()).toEqual([
					["reject", false, true],
					["reject", false, false],
				])
			})
		})
	})

	describe("ttml syllables", () => {
		const SYLLABLE_VIDEO = "syllablesAB"
		const AMAZING = '<span begin="12.000" end="12.600">Amazing</span>'
		const SPLIT_TTML = TTML.replace(
			AMAZING,
			'<span begin="12.000" end="12.200">A</span><span begin="12.200" end="12.400">ma</span><span begin="12.400" end="12.600">zing</span>'
		)
		const RETIMED_TTML = TTML.replace(
			'<span begin="13.200" end="13.800">How</span>',
			'<span begin="13.500" end="13.800">How</span>'
		)
		let ttmlLyric: number
		let council: number

		beforeEach(async () => {
			ttmlLyric = await seedLyric(db, owner, {
				lyrics: SPLIT_TTML,
				format: "ttml",
				videoId: SYLLABLE_VIDEO,
			})
			council = await seedCouncilMember(db, "c".repeat(64))
			await db.pool.query("UPDATE lyrics SET effective_score = 1 WHERE id = $1", [ttmlLyric])
		})

		function countingGate() {
			const calls: JevCheckInput[] = []
			const gate: JevGate = {
				check: async (input) => {
					calls.push(input)
					return { flagged: false, probability: 0.1 }
				},
			}
			return { calls, env: { ...db.env, JEV: gate } }
		}

		const saveTtml = async (lyrics: string, env: Env = db.env) => {
			const result = await saveRevision(env, ttmlLyric, owner, { lyrics, format: "ttml" })
			if (!result.ok) throw new Error(`save failed: ${result.reason}`)
			return result.revision
		}

		const sealable = async () =>
			(await getSealableVariants(db.env, SYLLABLE_VIDEO)).map((row) => row.id)

		async function reject(): Promise<void> {
			const result = await rejectLyric(db.env, ttmlLyric, council, {
				note: "Oversplit syllables.",
				source: "web",
			})
			if (!result.ok) throw new Error(`reject failed: ${result.reason}`)
		}

		it("diffs a syllable merge as a syllable row", async () => {
			const revision = await saveTtml(TTML)
			const diff = await diffRevisions(db.env, ttmlLyric, revision.id, null)
			expect(diff?.rows.filter((row) => row.kind === "syllable")).toEqual([
				{
					kind: "syllable",
					lineNo: 1,
					startMs: 12000,
					text: "Amazing grace! How sweet the sound",
					before: "A·ma·zing grace! How sweet the sound",
					after: "Amazing grace! How sweet the sound",
					moved: 0,
				},
			])
		})

		it("previews a syllable merge as a syllable row", async () => {
			const result = await previewRevision(db.env, ttmlLyric, owner, {
				lyrics: TTML,
				format: "ttml",
			})
			if (!result.ok) throw new Error(`preview failed: ${result.reason}`)
			expect(result.preview.diff.rows.map((row) => row.kind)).toEqual([
				"syllable",
				"same",
				"same",
				"gap",
			])
		})

		it("lapses a council rejection for a syllable-only edit", async () => {
			await reject()
			expect(await sealable()).toEqual([])

			const revision = await saveTtml(TTML)

			expect(revision.status).toBe("live")
			expect(await sealable()).toEqual([ttmlLyric])
		})

		it("lapses a council rejection for a syllable retime", async () => {
			await saveTtml(TTML)
			await reject()

			await saveTtml(RETIMED_TTML)

			expect(await sealable()).toEqual([ttmlLyric])
		})

		it("does not ask Jev about a syllable-only edit", async () => {
			const { calls, env } = countingGate()
			expect((await saveTtml(TTML, env)).status).toBe("live")
			expect(calls).toEqual([])
		})

		it("still asks Jev about a text edit on a word-synced lyric", async () => {
			const { calls, env } = countingGate()
			await saveTtml(SPLIT_TTML.replace(">sweet<", ">soft<"), env)
			expect(calls).toHaveLength(1)
		})

		it("shows a syllable retime in the council card", async () => {
			await db.pool.query(
				"UPDATE lyrics SET committee_approved_at = 1700000000, committee_approved_by = $2 WHERE id = $1",
				[ttmlLyric, council]
			)
			const pending = await saveTtml(
				SPLIT_TTML.replace(
					'<span begin="13.200" end="13.800">How</span>',
					'<span begin="13.500" end="13.800">How</span>'
				)
			)
			expect(pending.status).toBe("pending")
			const card = (await listPendingCards(db.env)).find((c) => c.revisionId === pending.id)
			expect(card?.diffPreview).toBe("Syllable timing changed on 1 line.")
		})
	})
})
