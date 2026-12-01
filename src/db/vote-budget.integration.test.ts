import { config } from "@/config"
import { pruneVoteBudgetLedger } from "@/db/vote-budget"
import { castVote, removeVote } from "@/db/votes"
import { resyncVoteCounts } from "@/jobs/resync-vote-counts"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedCouncilMember,
	seedUser,
	wipeRevisionData,
} from "@/test/integration-harness"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"

const DAY = 86400
const AGED = 1_700_000_000

describeIntegration("vote budgets (integration)", () => {
	let db: IntegrationDb
	let seq = 0
	let submitter: number

	const now = () => Math.floor(Date.now() / 1000)

	async function lyric(): Promise<number> {
		const { rows } = await db.pool.query<{ id: number }>(
			`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics, format,
				sync_type, submitter_id)
			 VALUES ($1, $2, 'Artist', 180, $2, 'artist', 'gz', 'lrc', 'linesync', $3)
			 RETURNING id`,
			[`BUDG${String(++seq).padStart(7, "0")}`, `song ${seq}`, submitter]
		)
		return rows[0].id
	}

	const lyrics = (n: number) => Promise.all(Array.from({ length: n }, () => lyric()))

	async function agedUser(): Promise<number> {
		const id = await seedUser(db, `budget-${++seq}`)
		await db.pool.query("UPDATE users SET created_at = $1 WHERE id = $2", [AGED, id])
		return id
	}

	const countsAt = async (lyricsId: number, userId: number): Promise<number | null> =>
		(
			await db.pool.query<{ counts_at: number | null }>(
				"SELECT counts_at FROM votes WHERE lyrics_id = $1 AND user_id = $2",
				[lyricsId, userId]
			)
		).rows[0].counts_at

	const counts = async (lyricsId: number) =>
		(
			await db.pool.query<{ upvotes: number; downvotes: number; standing_down: number }>(
				"SELECT upvotes, downvotes, standing_down FROM lyrics WHERE id = $1",
				[lyricsId]
			)
		).rows[0]

	async function mature(lyricsId: number, userId: number) {
		await db.pool.query("UPDATE votes SET counts_at = $1 WHERE lyrics_id = $2 AND user_id = $3", [
			now() - 60,
			lyricsId,
			userId,
		])
	}

	beforeAll(async () => {
		db = await openIntegrationDb()
	})

	afterAll(async () => {
		await wipeRevisionData(db)
		await db.pool.end()
	})

	beforeEach(async () => {
		await wipeRevisionData(db)
		submitter = await agedUser()
	})

	const createdAt = async (userId: number): Promise<number> =>
		(
			await db.pool.query<{ created_at: number }>("SELECT created_at FROM users WHERE id = $1", [
				userId,
			])
		).rows[0].created_at

	it("holds every vote from a fresh key until the key is a day old, then counts it", async () => {
		const voter = await seedUser(db, `fresh-${++seq}`, Math.floor(Date.now() / 1000))
		const until = (await createdAt(voter)) + config.freshKey.holdSec
		const [up, down] = await lyrics(2)

		expect(await castVote(db.env, up, voter, 1)).toMatchObject({ success: true, countsAt: until })
		expect(await castVote(db.env, down, voter, -1)).toMatchObject({
			success: true,
			countsAt: until,
		})
		expect(await counts(up)).toMatchObject({ upvotes: 0 })
		expect(await counts(down)).toMatchObject({ downvotes: 0 })

		await mature(up, voter)
		await mature(down, voter)
		await db.pool.query("UPDATE users SET standing_at = 1 WHERE id = $1", [voter])
		await resyncVoteCounts(db.env)
		expect(await counts(up)).toMatchObject({ upvotes: 1 })
		expect(await counts(down)).toMatchObject({ downvotes: 1 })
	})

	it("spreads a fresh key's held downvotes over the downvote budget once it is a day old", async () => {
		const voter = await seedUser(db, `fresh-${++seq}`, Math.floor(Date.now() / 1000))
		const until = (await createdAt(voter)) + config.freshKey.holdSec
		const results = []
		for (const id of await lyrics(config.voteBudget.down * 2)) {
			results.push((await castVote(db.env, id, voter, -1)).countsAt)
		}

		expect(results).toEqual([
			...Array(config.voteBudget.down).fill(until),
			...Array(config.voteBudget.down).fill(until + config.voteBudget.windowSec + 1),
		])
	})

	it("leaves a fresh key's self vote alone", async () => {
		const voter = await seedUser(db, `fresh-${++seq}`, Math.floor(Date.now() / 1000))
		submitter = voter
		const own = await lyric()
		expect(await castVote(db.env, own, voter, 1)).toMatchObject({ success: true, countsAt: null })
	})

	it("holds downvotes past the rolling budget at any key age, and a held standing downvote counts nowhere until it matures", async () => {
		const voter = await agedUser()
		await db.pool.query("UPDATE users SET standing_at = $1 WHERE id = $2", [AGED, voter])
		const targets = await lyrics(config.voteBudget.down + 1)
		for (const id of targets) await castVote(db.env, id, voter, -1)

		const first = (
			await db.pool.query<{ first_at: number }>(
				"SELECT MIN(first_at) AS first_at FROM vote_budget_ledger WHERE user_id = $1",
				[voter]
			)
		).rows[0].first_at
		const held = targets[targets.length - 1]
		expect(await countsAt(targets[0], voter)).toBeNull()
		expect(await countsAt(held, voter)).toBe(first + DAY + 1)
		expect(await counts(held)).toMatchObject({ downvotes: 0, standing_down: 0 })

		await mature(held, voter)
		await db.pool.query("UPDATE lyrics SET upvotes = 99 WHERE id = $1", [targets[0]])
		expect(await resyncVoteCounts(db.env, { maturedOnly: true })).toEqual({ repaired: 1 })
		expect(await counts(held)).toMatchObject({ downvotes: 1, standing_down: 1 })
		expect(await counts(targets[0])).toMatchObject({ upvotes: 99 })
	})

	const countedFrom = async (lyricsId: number, userId: number): Promise<number> =>
		(
			await db.pool.query<{ from: number }>(
				`SELECT GREATEST(first_cast_at, COALESCE(counts_at, 0)) AS from
				 FROM votes WHERE lyrics_id = $1 AND user_id = $2`,
				[lyricsId, userId]
			)
		).rows[0].from

	async function release(lyricsId: number, userId: number, at: number) {
		await db.pool.query(
			"UPDATE votes SET counts_at = $1, first_cast_at = $2, created_at = $2 WHERE lyrics_id = $3 AND user_id = $4",
			[at, at - DAY, lyricsId, userId]
		)
		await db.pool.query(
			"UPDATE vote_budget_ledger SET counts_at = $1 WHERE lyrics_id = $2 AND user_id = $3",
			[at, lyricsId, userId]
		)
	}

	it("regression: flipping a released downvote never moves its release time back", async () => {
		const voter = await agedUser()
		const targets = await lyrics(config.voteBudget.down + 1)
		for (const id of targets) await castVote(db.env, id, voter, -1)
		const held = targets[targets.length - 1]
		const released = now() - 60
		await release(held, voter, released)

		const up = await castVote(db.env, held, voter, 1)
		expect(up.countsAt).toBeNull()
		expect(await countedFrom(held, voter)).toBe(released)

		const back = await castVote(db.env, held, voter, -1)
		expect(back.countsAt).toBeNull()
		expect(await countedFrom(held, voter)).toBe(released)
	})

	it("regression: flipping a fresh key's released upvote once the key is a day old keeps its release time", async () => {
		const voter = await seedUser(db, `fresh-${++seq}`, Math.floor(Date.now() / 1000))
		const [target] = await lyrics(1)
		await castVote(db.env, target, voter, 1)
		await db.pool.query("UPDATE users SET created_at = $1 WHERE id = $2", [AGED, voter])
		const released = now() - 60
		await release(target, voter, released)

		const down = await castVote(db.env, target, voter, -1)
		expect(down.countsAt).toBeNull()
		expect(await countedFrom(target, voter)).toBe(released)
	})

	it("a flip of a vote that is still held reports it as held", async () => {
		const voter = await seedUser(db, `fresh-${++seq}`, Math.floor(Date.now() / 1000))
		const until = (await createdAt(voter)) + config.freshKey.holdSec
		const [target] = await lyrics(1)
		await castVote(db.env, target, voter, 1)
		await db.pool.query("UPDATE users SET created_at = $1 WHERE id = $2", [AGED, voter])

		expect(await castVote(db.env, target, voter, -1)).toMatchObject({ countsAt: until })
	})

	it("removing or flipping votes does not give the budget back", async () => {
		const voter = await agedUser()
		const spent = await lyrics(config.voteBudget.down)
		for (const id of spent) await castVote(db.env, id, voter, -1)
		for (const id of spent.slice(0, 2)) await removeVote(db.env, id, voter)
		for (const id of spent.slice(2, 4)) await castVote(db.env, id, voter, 1)

		const next = await lyric()
		const result = await castVote(db.env, next, voter, -1)
		expect(result.countsAt).not.toBeNull()
		expect(await countsAt(next, voter)).not.toBeNull()

		const again = await castVote(db.env, spent[0], voter, -1)
		expect(again.countsAt).toBeNull()
	})

	it("council members are exempt", async () => {
		const member = await seedCouncilMember(db, `council-${++seq}`)
		const targets = await lyrics(config.voteBudget.down + 2)
		for (const id of targets) await castVote(db.env, id, member, -1)
		const rows = await db.pool.query(
			"SELECT 1 FROM votes WHERE user_id = $1 AND counts_at IS NOT NULL",
			[member]
		)
		expect(rows.rowCount).toBe(0)
	})

	it("concurrent votes from one key never count more than the budget", async () => {
		const voter = await agedUser()
		const targets = await lyrics(config.voteBudget.down * 3)
		await Promise.all(targets.map((id) => castVote(db.env, id, voter, -1)))
		const { rows } = await db.pool.query<{ now: number; held: number }>(
			`SELECT COUNT(*) FILTER (WHERE counts_at IS NULL)::int AS now,
				COUNT(*) FILTER (WHERE counts_at IS NOT NULL)::int AS held
			 FROM votes WHERE user_id = $1`,
			[voter]
		)
		expect(rows[0]).toEqual({ now: config.voteBudget.down, held: config.voteBudget.down * 2 })
	})

	it("spreads a downvote burst so no day ever counts more than the budget", async () => {
		const voter = await agedUser()
		const targets = await lyrics(config.voteBudget.down * 3)
		for (const id of targets) await castVote(db.env, id, voter, -1)
		const { rows } = await db.pool.query<{ e: number }>(
			"SELECT COALESCE(counts_at, first_cast_at) AS e FROM votes WHERE user_id = $1 ORDER BY e",
			[voter]
		)
		const counted = rows.map((r) => Number(r.e))
		for (let i = 0; i + config.voteBudget.down < counted.length; i++) {
			expect(counted[i + config.voteBudget.down] - counted[i]).toBeGreaterThan(DAY)
		}
		expect(counted[counted.length - 1] - counted[0]).toBeGreaterThanOrEqual(2 * DAY)
	})

	it("prunes only ledger rows that can no longer change a hold or a release time", async () => {
		const voter = await agedUser()
		const [settled, released, recent, waiting] = await lyrics(4)
		const t = now()
		await db.pool.query(
			`INSERT INTO vote_budget_ledger (user_id, lyrics_id, direction, first_at, counts_at) VALUES
				($1, $2, -1, $6, NULL), ($1, $3, -1, $6, $7), ($1, $4, -1, $8, NULL), ($1, $5, -1, $6, $9)`,
			[voter, settled, released, recent, waiting, t - 4 * DAY, t - 3 * DAY, t - 3600, t + 3600]
		)

		await pruneVoteBudgetLedger(db.env)

		const { rows } = await db.pool.query<{ lyrics_id: number }>(
			"SELECT lyrics_id FROM vote_budget_ledger WHERE user_id = $1 ORDER BY lyrics_id",
			[voter]
		)
		expect(rows.map((r) => r.lyrics_id)).toEqual([released, recent, waiting].sort((a, b) => a - b))
	})
})
