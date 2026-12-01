import { config } from "@/config"
import { getMySubmissions } from "@/db/feed"
import { findByVideoId, getLyricsById, softDeleteLyrics, submitLyrics } from "@/db/lyrics"
import { evictReleasedUploads } from "@/jobs/release-fresh-uploads"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedCouncilMember,
	wipeRevisionData,
} from "@/test/integration-harness"
import type { LyricsSubmission } from "@/types"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"

const { holdSec, dailyUploads } = config.submission.freshKey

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
			"UPDATE users SET created_at = EXTRACT(EPOCH FROM NOW())::INTEGER - $1 WHERE id = $2",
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
	})

	it("holds a new key's lyric from lookups until the key is a day old, but its owner still sees it", async () => {
		const fresh = await seedKey("fresh-key", 60)
		const { id } = await submitLyrics(db.env, submission("Xq3vB7nP0aA"), fresh)

		expect(await findByVideoId(db.env, "Xq3vB7nP0aA")).toBeNull()
		expect((await getLyricsById(db.env, id))?.id).toBe(id)
		expect((await getMySubmissions(db.env, fresh, 10)).map((r) => r.id)).toEqual([id])

		await age(fresh, holdSec + 60)
		expect((await findByVideoId(db.env, "Xq3vB7nP0aA"))?.id).toBe(id)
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

		await evictReleasedUploads(db.env)
		expect(db.cache.store.has("v:Xq3vB7nP0aC")).toBe(true)

		await age(fresh, holdSec + 60)
		await evictReleasedUploads(db.env)
		expect(db.cache.store.has("v:Xq3vB7nP0aC")).toBe(false)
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
