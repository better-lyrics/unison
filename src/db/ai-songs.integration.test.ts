import { recordLabel, setOverride, videosToCheck } from "@/db/ai-songs"
import { getMySubmissions } from "@/db/feed"
import {
	findByIsrc,
	findBySongArtist,
	findServedByVideoId,
	findVariantsByVideoId,
	getLyricsById,
	searchBySongArtist,
} from "@/db/lyrics"
import { getSubmissionsByUser } from "@/db/profile"
import { searchByQuery } from "@/db/search"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedLyric,
	seedUser,
} from "@/test/integration-harness"
import { readRevisionFixture } from "@/test/lyric-fixtures"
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

	it("asks again after a day when YouTube gave no answer", async () => {
		await addLyric("izrUfSWD4lA")
		await recordLabel(db.env, "izrUfSWD4lA", null)
		expect(await videosToCheck(db.env, 10)).toEqual([])
		await db.pool.query("UPDATE song_ai_labels SET checked_at = checked_at - $1::INTEGER", [
			DAY + 60,
		])
		expect(await videosToCheck(db.env, 10)).toEqual(["izrUfSWD4lA"])
	})

	it("checks new videos first, then stale ones, and skips recent ones", async () => {
		for (const id of ["staleVideo1", "newVideo001", "freshVideo1"]) await addLyric(id)
		await checkedAgo("staleVideo1", 40 * DAY)
		await checkedAgo("freshVideo1", DAY)
		expect(await videosToCheck(db.env, 10)).toEqual(["newVideo001", "staleVideo1"])
	})

	it("marks an AI song on every way to read a lyric", async () => {
		await db.pool.query("TRUNCATE users CASCADE")
		db.cache.store.clear()
		const keyId = "a".repeat(64)
		const submitter = await seedUser(db, keyId)
		const id = await seedLyric(db, submitter, {
			lyrics: readRevisionFixture("amazing-grace.lrc"),
			format: "lrc",
			videoId: "izrUfSWD4lA",
		})
		await db.pool.query("UPDATE lyrics SET isrc = 'GBUM71029604' WHERE id = $1", [id])
		await recordLabel(db.env, "izrUfSWD4lA", true)

		const byVideo = () => findServedByVideoId(db.env, "izrUfSWD4lA")
		const rows = [
			(await byVideo())?.row,
			(await byVideo())?.row,
			await findByIsrc(db.env, "GBUM71029604"),
			await findBySongArtist(db.env, "Amazing Grace", "Traditional"),
			await getLyricsById(db.env, id),
			...(await findVariantsByVideoId(db.env, "izrUfSWD4lA", 5)),
			...(await searchBySongArtist(db.env, "Amazing Grace", "Traditional")),
			...(await searchByQuery(db.env, "amazing grace", 5)),
			...(await getMySubmissions(db.env, submitter, 5)),
		]
		expect(rows.map((row) => row?.ai_generated)).toEqual(Array(9).fill(true))
		const [tile] = await getSubmissionsByUser(db.env, keyId, 5, null)
		expect(tile.aiGenerated).toBe(true)
	})
})
