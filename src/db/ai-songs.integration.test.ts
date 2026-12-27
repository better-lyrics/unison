import { recordLabel, setOverride, videosToCheck } from "@/db/ai-songs"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
} from "@/test/integration-harness"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"

const DAY = 86400

describeIntegration("song labels (integration)", () => {
	let db: IntegrationDb

	const stored = async (videoId: string) =>
		(
			await db.pool.query(
				"SELECT labelled, override, checked_at, COALESCE(override, labelled) AS marked FROM song_ai_labels WHERE video_id = $1",
				[videoId]
			)
		).rows[0]

	const addLyric = (videoId: string) =>
		db.pool.query(
			`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics, format)
			 VALUES ($1, 'Song', 'Artist', 180, 'song', 'artist', 'gz', 'lrc')`,
			[videoId]
		)

	const checkedAgo = (videoId: string, seconds: number) =>
		db.pool.query(
			`INSERT INTO song_ai_labels (video_id, checked_at)
			 VALUES ($1, EXTRACT(EPOCH FROM NOW())::INTEGER - $2::INTEGER)`,
			[videoId, seconds]
		)

	const reset = () =>
		db.pool.query("TRUNCATE song_ai_labels, lyrics, requested_songs RESTART IDENTITY CASCADE")

	beforeAll(async () => {
		db = await openIntegrationDb()
	})
	beforeEach(reset)
	afterAll(async () => {
		await reset()
		await db.pool.end()
	})

	it("keeps a correction when YouTube still shows the label", async () => {
		await setOverride(db.env, "izrUfSWD4lA", false)
		expect(await recordLabel(db.env, "izrUfSWD4lA", true)).toBe(false)
		expect(await stored("izrUfSWD4lA")).toMatchObject({ labelled: true, marked: false })
	})

	it("reports a change only when the mark flips", async () => {
		expect(await recordLabel(db.env, "izrUfSWD4lA", true)).toBe(true)
		expect(await recordLabel(db.env, "izrUfSWD4lA", true)).toBe(false)
		expect(await recordLabel(db.env, "izrUfSWD4lA", false)).toBe(true)
	})

	it("keeps the label when YouTube gives no answer", async () => {
		await recordLabel(db.env, "izrUfSWD4lA", true)
		expect(await recordLabel(db.env, "izrUfSWD4lA", null)).toBe(false)
		expect((await stored("izrUfSWD4lA")).marked).toBe(true)
	})

	it("checks new videos first, then stale ones, and skips recent ones", async () => {
		for (const id of ["staleVideo1", "newVideo001", "freshVideo1"]) await addLyric(id)
		await checkedAgo("staleVideo1", 40 * DAY)
		await checkedAgo("freshVideo1", DAY)
		expect(await videosToCheck(db.env, 10)).toEqual(["newVideo001", "staleVideo1"])
	})
})
