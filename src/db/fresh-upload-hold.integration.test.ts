import { config } from "@/config"
import { setBanned } from "@/db/bans"
import { findSongForVideo } from "@/db/artwork"
import { getMySubmissions } from "@/db/feed"
import {
	countVariantsByVideoId,
	findByVideoId,
	findServedByVideoId,
	findVariantsByVideoId,
	getLyricsById,
	softDeleteLyrics,
	submitLyrics,
} from "@/db/lyrics"
import { getSubmissionsByUser } from "@/db/profile"
import { submitReport } from "@/db/reports"
import { cleanupFulfilledRequests } from "@/jobs/cleanup-fulfilled-requests"
import { releaseFreshUploads } from "@/jobs/release-fresh-uploads"
import { videoLinkRoutes } from "@/routes/video-links"
import {
	compareWithLive,
	diffRevisions,
	getRevisionDetail,
	listRevisions,
	previewRevision,
} from "@/services/lyric-revisions"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedCouncilMember,
	seedSession,
	wipeRevisionData,
} from "@/test/integration-harness"
import type { LyricsSubmission } from "@/types"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"

const { holdSec, dailyUploads } = config.freshKey

const SYNCED_LRC =
	"[00:01.00]lanterns drift along the river\n[00:05.00]we watched them fade to grey"

function submission(videoId: string): LyricsSubmission {
	return {
		videoId,
		song: "Paper Lanterns",
		artist: "Mira Vale",
		duration: 200,
		lyrics: "lanterns drift along the river\nwe watched them fade to grey",
		format: "plain",
		syncType: "plain",
		language: "en",
	}
}

describeIntegration("fresh key uploads (integration)", () => {
	let db: IntegrationDb

	const seedKey = async (keyId: string, ageSec: number): Promise<number> =>
		(
			await db.pool.query(
				"INSERT INTO users (key_id, created_at) VALUES ($1, EXTRACT(EPOCH FROM NOW())::INTEGER - $2) RETURNING id",
				[keyId, ageSec]
			)
		).rows[0].id as number

	const age = (userId: number, ageSec: number) =>
		db.pool.query(
			`WITH old AS (SELECT created_at FROM users WHERE id = $2),
			moved AS (
				UPDATE users SET created_at = EXTRACT(EPOCH FROM NOW())::INTEGER - $1 WHERE id = $2
				RETURNING created_at
			)
			UPDATE lyrics SET created_at = created_at - ((SELECT created_at FROM old) - (SELECT created_at FROM moved))
			WHERE submitter_id = $2`,
			[ageSec, userId]
		)

	beforeAll(async () => {
		db = await openIntegrationDb()
	})

	afterAll(async () => {
		await db.pool.end()
	})

	beforeEach(async () => {
		await wipeRevisionData(db)
		await db.pool.query("DELETE FROM lyrics_requests")
		await db.pool.query("DELETE FROM requested_songs")
	})

	it("holds a new key's lyric from every public read until the key is a day old", async () => {
		const settled = await seedKey("settled-key", 30 * 86400)
		const fresh = await seedKey("fresh-key", 60)
		const { id: publicId } = await submitLyrics(db.env, submission("Xq3vB7nP0aA"), settled)
		const { id } = await submitLyrics(db.env, submission("Xq3vB7nP0aA"), fresh)
		await submitLyrics(db.env, submission("Xq3vB7nP0aG"), fresh)

		expect((await findByVideoId(db.env, "Xq3vB7nP0aA"))?.id).toBe(publicId)
		expect((await findVariantsByVideoId(db.env, "Xq3vB7nP0aA", 10)).map((r) => r.id)).toEqual([
			publicId,
		])
		expect(await countVariantsByVideoId(db.env, "Xq3vB7nP0aA")).toBe(1)
		expect(await getLyricsById(db.env, id)).toBeNull()
		expect(await getSubmissionsByUser(db.env, "fresh-key", 10, null)).toEqual([])
		expect(await findSongForVideo(db.env, "Xq3vB7nP0aG")).toBeNull()

		await age(fresh, holdSec + 60)
		db.cache.store.clear()
		expect(await countVariantsByVideoId(db.env, "Xq3vB7nP0aA")).toBe(2)
		expect((await getLyricsById(db.env, id))?.id).toBe(id)
	})

	it("regression: a held lyric's revisions are readable only by its owner", async () => {
		const fresh = await seedKey("fresh-key", 60)
		const { id } = await submitLyrics(db.env, submission("Xq3vB7nP0aF"), fresh)
		const [base] = (await listRevisions(db.env, id, fresh)) ?? []
		expect(base).toBeDefined()

		expect(await listRevisions(db.env, id)).toBeNull()
		expect(await getRevisionDetail(db.env, id, base.id)).toBeNull()
		expect(await diffRevisions(db.env, id, base.id, null)).toBeNull()
		expect((await getRevisionDetail(db.env, id, base.id, fresh))?.lyrics).toContain("lanterns")
	})

	it("regression: another key cannot preview or compare an edit of a held lyric", async () => {
		const settled = await seedKey("settled-key", 30 * 86400)
		await submitLyrics(db.env, submission("Xq3vB7nP0aH"), settled)
		const fresh = await seedKey("fresh-key", 60)
		const { id } = await submitLyrics(db.env, submission("Xq3vB7nP0aI"), fresh)

		expect(
			await previewRevision(db.env, id, settled, { lyrics: "a brand new line", format: "plain" })
		).toEqual({ ok: false, reason: "not_found" })
		expect(
			await compareWithLive(db.env, id, settled, { lyrics: "a brand new line", format: "plain" })
		).toEqual({ ok: false, reason: "not_found" })
	})

	it("regression: video links and reports do not answer for a held lyric", async () => {
		const settled = await seedKey("settled-key", 30 * 86400)
		const fresh = await seedKey("fresh-key", 60)
		const { id } = await submitLyrics(db.env, submission("Xq3vB7nP0aK"), fresh)

		const res = await videoLinkRoutes(db.env).handle(
			new Request(`http://localhost/lyrics/${id}/videos`)
		)
		expect(await res.json()).toEqual({ success: true, data: { videos: [] } })
		expect(await submitReport(db.env, id, settled, { reason: "spam" })).toMatchObject({
			success: false,
		})
	})

	it("regression: a council member reads a pending revision on a banned lyric", async () => {
		const owner = await seedKey("owner-key", 30 * 86400)
		const suggester = await seedKey("suggester-key", 30 * 86400)
		const member = await seedCouncilMember(db, "member-key")
		const { id } = await submitLyrics(db.env, submission("Xq3vB7nP0aJ"), owner)
		const pending = (
			await db.pool.query(
				`INSERT INTO lyric_revisions (lyrics_id, rev_no, lyrics, format, sync_type, language,
					content_hash, author_id, status)
				SELECT lyrics_id, 2, lyrics, format, sync_type, language, 'changed', $2, 'pending'
				FROM lyric_revisions WHERE lyrics_id = $1 AND rev_no = 1
				RETURNING id`,
				[id, suggester]
			)
		).rows[0].id as number
		await db.pool.query("UPDATE users SET banned_at = 1 WHERE id = $1", [owner])

		expect(await diffRevisions(db.env, id, pending, null)).toBeNull()
		expect(await diffRevisions(db.env, id, pending, null, member)).not.toBeNull()
	})

	it("shows a held lyric to its owner with the time it is released", async () => {
		const fresh = await seedKey("fresh-key", 60)
		const until =
			(await db.pool.query("SELECT created_at FROM users WHERE id = $1", [fresh])).rows[0]
				.created_at + holdSec
		const submitted = await submitLyrics(db.env, submission("Xq3vB7nP0aD"), fresh)
		expect(submitted.heldUntil).toBe(until)

		const own = await findServedByVideoId(db.env, "Xq3vB7nP0aD", "fresh-key", true)
		expect(own).toMatchObject({
			variant: "own",
			row: { id: submitted.id, hidden: false, held_until: until },
		})
		expect(await findServedByVideoId(db.env, "Xq3vB7nP0aD", "other-key")).toBeNull()
		expect(await getLyricsById(db.env, submitted.id, fresh)).toMatchObject({ held_until: until })
		expect(await getMySubmissions(db.env, fresh, 10)).toMatchObject([{ held_until: until }])
		expect(
			await getSubmissionsByUser(db.env, "fresh-key", 10, null, { sort: "newest" }, true)
		).toMatchObject([{ id: submitted.id, heldUntil: until }])
	})

	it("serves a new council member's lyric at once", async () => {
		const member = await seedCouncilMember(db, "fresh-member")
		const { id } = await submitLyrics(db.env, submission("Xq3vB7nP0aB"), member)
		expect((await findByVideoId(db.env, "Xq3vB7nP0aB"))?.id).toBe(id)
	})

	it("evicts the cached lookup of a video once its held lyric is released", async () => {
		const settled = await seedKey("settled-key", 30 * 86400)
		const fresh = await seedKey("fresh-key", 60)
		await submitLyrics(db.env, submission("Xq3vB7nP0aC"), settled)
		await submitLyrics(db.env, submission("Xq3vB7nP0aC"), fresh)
		await findByVideoId(db.env, "Xq3vB7nP0aC")
		expect(db.cache.store.has("v:Xq3vB7nP0aC")).toBe(true)

		await releaseFreshUploads(db.env)
		expect(db.cache.store.has("v:Xq3vB7nP0aC")).toBe(true)

		await age(fresh, holdSec + 60)
		expect((await releaseFreshUploads(db.env)).videosEvicted).toBe(1)
		expect(db.cache.store.has("v:Xq3vB7nP0aC")).toBe(false)

		await findByVideoId(db.env, "Xq3vB7nP0aC")
		expect(await releaseFreshUploads(db.env)).toEqual({ videosEvicted: 0, fulfilled: 0 })
		expect(db.cache.store.has("v:Xq3vB7nP0aC")).toBe(true)
	})

	it("credits a request fill once when a held lyric is released", async () => {
		const fresh = await seedKey("fresh-key", 60)
		await db.pool.query(
			"INSERT INTO requested_songs (video_id, song, artist) VALUES ('Xq3vB7nP0aE', 's', 'a')"
		)
		await db.pool.query(
			"INSERT INTO lyrics_requests (video_id, requester_id, requester_type) VALUES ('Xq3vB7nP0aE', 'asker', 'extension')"
		)
		const { id } = await submitLyrics(
			db.env,
			{ ...submission("Xq3vB7nP0aE"), lyrics: SYNCED_LRC, format: "lrc", syncType: "linesync" },
			fresh
		)
		const fills = async () =>
			(
				await db.pool.query(
					"SELECT count(*)::int AS n FROM contribution_events WHERE user_id = $1 AND kind = 'request-filled'",
					[fresh]
				)
			).rows[0].n
		expect(await fills()).toBe(0)

		await age(fresh, holdSec + 60)
		expect(await releaseFreshUploads(db.env)).toMatchObject({ fulfilled: 1 })
		await db.pool.query(
			"INSERT INTO lyrics_requests (video_id, requester_id, requester_type) VALUES ('Xq3vB7nP0aE', 'late-asker', 'extension')"
		)
		expect(await releaseFreshUploads(db.env)).toMatchObject({ fulfilled: 0 })
		expect(await fills()).toBe(1)
		expect(
			(await db.pool.query("SELECT lyrics_id FROM request_fulfillments")).rows.map(
				(r) => r.lyrics_id
			)
		).toEqual([id])
	})

	it("credits a released lyric's request fill before the startup cleanup deletes the requests", async () => {
		const fresh = await seedKey("fresh-key", 60)
		await db.pool.query(
			"INSERT INTO requested_songs (video_id, song, artist) VALUES ('Xq3vB7nP0aL', 's', 'a')"
		)
		await db.pool.query(
			"INSERT INTO lyrics_requests (video_id, requester_id, requester_type) VALUES ('Xq3vB7nP0aL', 'asker', 'extension')"
		)
		await submitLyrics(
			db.env,
			{ ...submission("Xq3vB7nP0aL"), lyrics: SYNCED_LRC, format: "lrc", syncType: "linesync" },
			fresh
		)
		await age(fresh, holdSec + 60)

		await cleanupFulfilledRequests(db.env)
		const fills = await db.pool.query(
			"SELECT count(*)::int AS n FROM contribution_events WHERE user_id = $1 AND kind = 'request-filled'",
			[fresh]
		)
		expect(fills.rows[0].n).toBe(1)
	})

	it("credits a held lyric's request fill when its submitter is unbanned after the release window", async () => {
		const fresh = await seedKey("fresh-key", 60)
		await db.pool.query(
			"INSERT INTO requested_songs (video_id, song, artist) VALUES ('Xq3vB7nP0aM', 's', 'a')"
		)
		await db.pool.query(
			"INSERT INTO lyrics_requests (video_id, requester_id, requester_type) VALUES ('Xq3vB7nP0aM', 'asker', 'extension')"
		)
		await submitLyrics(
			db.env,
			{ ...submission("Xq3vB7nP0aM"), lyrics: SYNCED_LRC, format: "lrc", syncType: "linesync" },
			fresh
		)
		await setBanned(db.env, "fresh-key", true)
		await age(fresh, holdSec + config.freshKey.releaseLookbackSec + 3600)
		await db.pool.query("UPDATE users SET banned_at = created_at + 60 WHERE id = $1", [fresh])
		await releaseFreshUploads(db.env)

		await setBanned(db.env, "fresh-key", false)
		const fills = await db.pool.query(
			"SELECT count(*)::int AS n FROM contribution_events WHERE user_id = $1 AND kind = 'request-filled'",
			[fresh]
		)
		expect(fills.rows[0].n).toBe(1)
	})

	it("regression: credits the fill on unban when the ban landed just after the hold ended", async () => {
		const fresh = await seedKey("fresh-key", 60)
		await db.pool.query(
			"INSERT INTO requested_songs (video_id, song, artist) VALUES ('Xq3vB7nP0aN', 's', 'a')"
		)
		await db.pool.query(
			"INSERT INTO lyrics_requests (video_id, requester_id, requester_type) VALUES ('Xq3vB7nP0aN', 'asker', 'extension')"
		)
		await submitLyrics(
			db.env,
			{ ...submission("Xq3vB7nP0aN"), lyrics: SYNCED_LRC, format: "lrc", syncType: "linesync" },
			fresh
		)
		await setBanned(db.env, "fresh-key", true)
		await age(fresh, holdSec + config.freshKey.releaseLookbackSec + 3600)
		await db.pool.query("UPDATE users SET banned_at = created_at + $2 WHERE id = $1", [
			fresh,
			holdSec + 600,
		])
		await releaseFreshUploads(db.env)

		await setBanned(db.env, "fresh-key", false)
		const fills = await db.pool.query(
			"SELECT count(*)::int AS n FROM contribution_events WHERE user_id = $1 AND kind = 'request-filled'",
			[fresh]
		)
		expect(fills.rows[0].n).toBe(1)
	})

	it("regression: a rival synced lyric right after release does not take a held lyric's fill", async () => {
		const fresh = await seedKey("fresh-key", 60)
		const rival = await seedKey("rival-key", 30 * 86400)
		await db.pool.query(
			"INSERT INTO requested_songs (video_id, song, artist) VALUES ('Xq3vB7nP0aO', 's', 'a')"
		)
		await db.pool.query(
			"INSERT INTO lyrics_requests (video_id, requester_id, requester_type) VALUES ('Xq3vB7nP0aO', 'asker', 'extension')"
		)
		const synced = {
			...submission("Xq3vB7nP0aO"),
			lyrics: SYNCED_LRC,
			format: "lrc" as const,
			syncType: "linesync" as const,
		}
		const { id } = await submitLyrics(db.env, synced, fresh)
		await age(fresh, holdSec + 60)

		await submitLyrics(db.env, synced, rival)
		await releaseFreshUploads(db.env)
		expect(
			(await db.pool.query("SELECT lyrics_id FROM request_fulfillments")).rows.map(
				(r) => r.lyrics_id
			)
		).toEqual([id])
	})

	it("shows the owner their held variant and its videos", async () => {
		const settled = await seedKey("settled-key", 30 * 86400)
		const fresh = await seedKey("fresh-key", 60)
		const { id: publicId } = await submitLyrics(db.env, submission("Xq3vB7nP0aP"), settled)
		const { id } = await submitLyrics(db.env, submission("Xq3vB7nP0aP"), fresh)

		expect((await findVariantsByVideoId(db.env, "Xq3vB7nP0aP", 10)).map((r) => r.id)).toEqual([
			publicId,
		])
		const own = await findVariantsByVideoId(db.env, "Xq3vB7nP0aP", 10, fresh)
		expect(own.find((r) => r.id === id)).toMatchObject({
			hidden: false,
			held_until: expect.any(Number),
		})

		seedSession(db, "owner-token", "fresh-key")
		const videos = async (headers: Record<string, string>) =>
			(
				await videoLinkRoutes(db.env).handle(
					new Request(`http://localhost/lyrics/${id}/videos`, { headers })
				)
			).json()
		expect(await videos({})).toEqual({ success: true, data: { videos: [] } })
		expect(await videos({ authorization: "Bearer owner-token" })).toEqual({
			success: true,
			data: { videos: [{ videoId: "Xq3vB7nP0aP", isPrimary: true }] },
		})
	})

	it("refuses a new key's upload past the first-day limit, counting deleted ones", async () => {
		const fresh = await seedKey("fresh-key", 60)
		const ids: number[] = []
		for (let i = 0; i < dailyUploads; i++) {
			const result = await submitLyrics(db.env, submission(`Xq3vB7nP1a${i}`), fresh)
			expect(result.created).toBe(true)
			ids.push(result.id)
		}
		await softDeleteLyrics(db.env, ids[0], fresh, "submitter")

		const refused = await submitLyrics(db.env, submission("Xq3vB7nP2aA"), fresh)
		expect(refused).toMatchObject({ created: false, refused: "new_key_limit" })
		expect(refused.heldUntil).toBeGreaterThan(Date.now() / 1000)

		await age(fresh, holdSec + 60)
		expect((await submitLyrics(db.env, submission("Xq3vB7nP2aA"), fresh)).created).toBe(true)
	})

	it("lets only one of two concurrent uploads take a new key's last slot", async () => {
		const fresh = await seedKey("fresh-key", 60)
		for (let i = 0; i < dailyUploads - 1; i++) {
			await submitLyrics(db.env, submission(`Xq3vB7nP3a${i}`), fresh)
		}
		const results = await Promise.all([
			submitLyrics(db.env, submission("Xq3vB7nP4aA"), fresh),
			submitLyrics(db.env, submission("Xq3vB7nP4aB"), fresh),
		])
		expect(results.filter((r) => r.created)).toHaveLength(1)
	})
})
