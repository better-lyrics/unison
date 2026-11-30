import { recordStrikes } from "@/db/vote-strikes"
import { recalculateScore } from "@/jobs/score-updater"
import {
	VOTE_INTEGRITY_LOCK,
	banHeldVoters,
	runCliquePass,
	runCohortDetector,
	undoVoteStrike,
} from "@/jobs/vote-integrity"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedCouncilMember,
	wipeRevisionData,
} from "@/test/integration-harness"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const MINUTE = 60
const HOUR = 3600
const DAY = 86400
const NOW = Math.floor(Date.now() / 1000)

let db: IntegrationDb
let seq = 0

async function seedKey(createdAt: number): Promise<number> {
	const { rows } = await db.pool.query<{ id: number }>(
		"INSERT INTO users (key_id, created_at) VALUES ($1, $2) RETURNING id",
		[`cohort-${process.pid}-${++seq}`, createdAt]
	)
	return rows[0].id
}

async function lyric(submitterId: number): Promise<number> {
	const { rows } = await db.pool.query<{ id: number }>(
		`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics, format,
			sync_type, submitter_id)
		 VALUES ($1, 'Song', 'Artist', 180, 'song', 'artist', 'gz', 'lrc', 'linesync', $2)
		 RETURNING id`,
		[`cohortVid${String(++seq).padStart(3, "0")}`, submitterId]
	)
	return rows[0].id
}

async function curatorWith(count: number, createdAt = NOW - 400 * DAY) {
	const curator = await seedKey(createdAt)
	const lyrics: number[] = []
	for (let i = 0; i < count; i++) lyrics.push(await lyric(curator))
	return { curator, lyrics }
}

const vote = (userId: number, lyricsId: number, dir: 1 | -1, at: number) =>
	db.pool.query(
		`INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at)
		VALUES ($1, $2, $3, 0, $4, $4)`,
		[lyricsId, userId, dir, at]
	)

async function burst(
	targets: number[],
	opts: { keys: number; dir: 1 | -1; perKey: number; gapSec: number; start: number }
): Promise<number[]> {
	const keys: number[] = []
	for (let k = 0; k < opts.keys; k++) {
		const key = await seedKey(opts.start - 5 * MINUTE + k)
		for (let i = 0; i < opts.perKey; i++) {
			const target = targets[(k + i) % targets.length]
			await vote(key, target, opts.dir, opts.start + k * 2 + i * opts.gapSec)
		}
		keys.push(key)
	}
	return keys
}

async function userState(ids: number[]) {
	const { rows } = await db.pool.query<{
		id: number
		banned: boolean
		discounted: boolean
		ban_cohort_id: number | null
		vote_strike_id: number | null
	}>(
		`SELECT id, banned_at IS NOT NULL AS banned, votes_discounted_at IS NOT NULL AS discounted,
			ban_cohort_id, vote_strike_id
		FROM users WHERE id = ANY($1::int[]) ORDER BY id`,
		[ids]
	)
	return rows
}

async function strikes() {
	const { rows } = await db.pool.query<{
		id: number
		kind: string
		submitter_id: number
		key_count: number
		repeat: boolean
		evidence: { action: string; direction: string | null; keyCount: number; heldCount: number }[]
	}>("SELECT id, kind, submitter_id, key_count, repeat, evidence FROM vote_strikes ORDER BY id")
	return rows
}

async function holds(strikeId: number): Promise<number[]> {
	const { rows } = await db.pool.query<{ user_id: number }>(
		"SELECT user_id FROM vote_strike_holds WHERE strike_id = $1 ORDER BY user_id",
		[strikeId]
	)
	return rows.map((r) => r.user_id)
}

async function downvotes(ids: number[]): Promise<number[]> {
	const { rows } = await db.pool.query<{ downvotes: number }>(
		"SELECT downvotes FROM lyrics WHERE id = ANY($1::int[]) ORDER BY id",
		[ids]
	)
	return rows.map((r) => r.downvotes)
}

async function councilKinds(): Promise<string[]> {
	const { rows } = await db.pool.query<{ kind: string }>(
		"SELECT kind FROM council_events ORDER BY id"
	)
	return rows.map((r) => r.kind)
}

describeIntegration("vote cohort detector", () => {
	beforeAll(async () => {
		db = await openIntegrationDb()
	})

	afterAll(async () => {
		await db.pool.query("DELETE FROM council_events")
		await db.pool.query("DELETE FROM ban_settlements")
		await wipeRevisionData(db)
		await db.pool.end()
	})

	beforeEach(async () => {
		await db.pool.query("DELETE FROM council_events")
		await db.pool.query("DELETE FROM ban_settlements")
		await wipeRevisionData(db)
	})

	describe("downvote cohorts", () => {
		it("bans a burst of fresh keys downvoting one curator and recounts the lyrics", async () => {
			const { curator, lyrics } = await curatorWith(20)
			const keys = await burst(lyrics, {
				keys: 30,
				dir: -1,
				perKey: 15,
				gapSec: 4,
				start: NOW - 40 * MINUTE,
			})
			for (const id of lyrics) await recalculateScore(db.env, id)
			expect(Math.min(...(await downvotes(lyrics)))).toBeGreaterThan(0)

			const result = await runCohortDetector(db.env, NOW)

			expect(result.skipped).toBe(false)
			const [strike] = await strikes()
			expect(strike).toMatchObject({ kind: "cohort", submitter_id: curator, repeat: false })
			expect(strike.evidence[0]).toMatchObject({ action: "ban", direction: "down", keyCount: 30 })
			expect((await userState(keys)).every((u) => u.banned && u.ban_cohort_id === strike.id)).toBe(
				true
			)
			expect(await downvotes(lyrics)).toEqual(lyrics.map(() => 0))
			expect(await councilKinds()).toContain("vote_cohort")
		})

		it("never bans keys with standing, council members or the community key, and holds them for the council", async () => {
			const { lyrics } = await curatorWith(20)
			const attackers = await burst(lyrics, {
				keys: 12,
				dir: -1,
				perKey: 10,
				gapSec: 4,
				start: NOW - 30 * MINUTE,
			})
			const standing = await seedKey(NOW - 300 * DAY)
			await db.pool.query("UPDATE users SET standing_at = $1 WHERE id = $2", [NOW - DAY, standing])
			const member = await seedCouncilMember(db, `cohort-member-${process.pid}`)
			for (const [i, id] of lyrics.slice(0, 3).entries()) {
				await vote(standing, id, -1, NOW - 20 * MINUTE + i * 300)
				await vote(member, id, -1, NOW - 19 * MINUTE + i * 300)
			}

			await runCohortDetector(db.env, NOW)

			const state = await userState([standing, member, ...attackers])
			expect(state.filter((u) => u.banned).map((u) => u.id)).toEqual(attackers)
			const [strike] = await strikes()
			expect(await holds(strike.id)).toEqual([standing, member].sort((a, b) => a - b))
			expect(strike.evidence[0].heldCount).toBe(2)
		})

		it("regression: a cohort aimed at a curator never makes the curator's own later strike a repeat", async () => {
			const { curator, lyrics } = await curatorWith(12)
			await burst(lyrics, { keys: 10, dir: -1, perKey: 6, gapSec: 5, start: NOW - 30 * MINUTE })
			await runCohortDetector(db.env, NOW)
			const fan = await seedKey(NOW - DAY)
			await vote(fan, lyrics[0], 1, NOW - MINUTE)

			const [strike] = await recordStrikes(db.env, [
				{
					userId: fan,
					submitterId: curator,
					votes: 1,
					ring: true,
					serial: false,
					lastVoteAt: NOW - MINUTE,
				},
			])

			expect(strike.repeat).toBe(false)
		})

		it("does not open a new case every run for the same held keys", async () => {
			const { lyrics } = await curatorWith(12)
			const keys: number[] = []
			for (let k = 0; k < 10; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				await db.pool.query("UPDATE users SET standing_at = $1 WHERE id = $2", [NOW - DAY, key])
				await vote(key, lyrics[k], -1, NOW - 30 * MINUTE + k * 60)
				keys.push(key)
			}

			await runCohortDetector(db.env, NOW)
			await runCohortDetector(db.env, NOW + 5 * MINUTE)

			expect(await strikes()).toHaveLength(1)
			expect((await userState(keys)).some((u) => u.banned)).toBe(false)
		})

		it("undo unbans exactly that cohort and counts its votes again", async () => {
			const { lyrics } = await curatorWith(12)
			const keys = await burst(lyrics, {
				keys: 10,
				dir: -1,
				perKey: 6,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			const manual = keys[0]
			await runCohortDetector(db.env, NOW)
			await db.pool.query("UPDATE users SET ban_cohort_id = NULL WHERE id = $1", [manual])
			const [strike] = await strikes()
			const admin = await seedCouncilMember(db, `cohort-admin-${process.pid}`)

			expect(await undoVoteStrike(db.env, strike.id, admin)).toBe("undone")

			const state = await userState(keys)
			expect(state.filter((u) => u.banned).map((u) => u.id)).toEqual([manual])
			expect(state.every((u) => u.ban_cohort_id === null)).toBe(true)
			const total = (await downvotes(lyrics)).reduce((a, b) => a + b, 0)
			expect(total).toBe(9 * 6)
			expect(await councilKinds()).toContain("vote_strike_undo")
		})
	})

	describe("upvote cohorts", () => {
		it("discounts a human-paced ring through a strike on the submitter it lifted", async () => {
			const { curator, lyrics } = await curatorWith(4, NOW - 30 * DAY)
			const ring = await burst(lyrics, {
				keys: 12,
				dir: 1,
				perKey: 2,
				gapSec: 10 * MINUTE,
				start: NOW - 50 * MINUTE,
			})

			await runCohortDetector(db.env, NOW)

			const [strike] = await strikes()
			expect(strike).toMatchObject({ kind: "cohort", submitter_id: curator })
			expect(strike.evidence[0]).toMatchObject({ action: "discount", direction: "up" })
			const state = await userState(ring)
			expect(state.every((u) => !u.banned && u.discounted && u.vote_strike_id === strike.id)).toBe(
				true
			)
		})

		it("bans a machine-paced ring", async () => {
			const { lyrics } = await curatorWith(10, NOW - 2 * DAY)
			const ring = await burst(lyrics, {
				keys: 12,
				dir: 1,
				perKey: 8,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})

			await runCohortDetector(db.env, NOW)

			expect((await userState(ring)).every((u) => u.banned && !u.discounted)).toBe(true)
		})

		it("catches a ring spread over many fresh submitter accounts created together", async () => {
			const targets: number[] = []
			for (let i = 0; i < 15; i++) {
				const submitter = await seedKey(NOW - 3 * HOUR + i * MINUTE)
				targets.push(await lyric(submitter))
			}
			const ring: number[] = []
			for (let k = 0; k < 12; k++) {
				const key = await seedKey(NOW - HOUR + k)
				for (let i = 0; i < 5; i++) {
					await vote(
						key,
						targets[(k * 5 + i) % targets.length],
						1,
						NOW - 40 * MINUTE + k * 30 + i * 3
					)
				}
				ring.push(key)
			}

			await runCohortDetector(db.env, NOW)

			expect((await userState(ring)).every((u) => u.banned)).toBe(true)
		})
	})

	it("leaves an honest viral burst alone", async () => {
		const curators: number[][] = []
		for (let i = 0; i < 10; i++) curators.push((await curatorWith(3)).lyrics)
		const fans: number[] = []
		for (let k = 0; k < 40; k++) {
			const fan = await seedKey(NOW - 50 * MINUTE + k * MINUTE)
			const first = NOW - 45 * MINUTE + k * MINUTE
			await vote(fan, curators[k % 10][k % 3], k % 7 === 0 ? -1 : 1, first)
			if (k % 2 === 0) await vote(fan, curators[(k + 5) % 10][(k + 1) % 3], 1, first + 4 * MINUTE)
			fans.push(fan)
		}

		const result = await runCohortDetector(db.env, NOW)

		expect(result.actions).toEqual([])
		expect(await strikes()).toEqual([])
		expect((await userState(fans)).some((u) => u.banned || u.discounted)).toBe(false)
	})

	it("skips a run while the vote integrity job holds the lock", async () => {
		const { lyrics } = await curatorWith(12)
		await burst(lyrics, { keys: 10, dir: -1, perKey: 6, gapSec: 4, start: NOW - 20 * MINUTE })
		const holder = await db.pool.connect()
		try {
			await holder.query("BEGIN")
			await holder.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", VOTE_INTEGRITY_LOCK)
			expect((await runCohortDetector(db.env, NOW)).skipped).toBe(true)
		} finally {
			await holder.query("COMMIT")
			holder.release()
		}
		expect(await strikes()).toEqual([])
	})

	it("alerts on fresh-key volume once an hour and on every new cohort", async () => {
		const { lyrics } = await curatorWith(20)
		await burst(lyrics, { keys: 30, dir: -1, perKey: 15, gapSec: 4, start: NOW - 40 * MINUTE })
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null))
		const previous = process.env.NTFY_TOPIC_URL
		process.env.NTFY_TOPIC_URL = "https://ntfy.invalid/topic"
		let titles: string[] = []
		try {
			await runCohortDetector(db.env, NOW)
			await runCohortDetector(db.env, NOW + 5 * MINUTE)
			titles = fetchSpy.mock.calls.map((c) =>
				String((c[1]?.headers as Record<string, string>).Title)
			)
		} finally {
			process.env.NTFY_TOPIC_URL = previous
			fetchSpy.mockRestore()
		}

		expect(titles.filter((t) => t.includes("volume"))).toHaveLength(1)
		expect(titles.filter((t) => t.includes("cohort"))).toHaveLength(1)
	})

	describe("clique pass", () => {
		it("opens a council case for aged keys that keep voting the same lyrics together", async () => {
			const targets: number[] = []
			for (let i = 0; i < 4; i++) targets.push(...(await curatorWith(2)).lyrics)
			const farm: number[] = []
			for (let k = 0; k < 4; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.slice(0, 6).entries()) {
					await vote(key, id, 1, NOW - 20 * DAY + i * DAY + k * HOUR)
				}
				farm.push(key)
			}
			const honest: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				await vote(key, targets[k], 1, NOW - 10 * DAY)
				await vote(key, targets[7], 1, NOW - 9 * DAY)
				honest.push(key)
			}

			const result = await runCliquePass(db.env, NOW)

			expect(result).toEqual({ cases: 1, keys: 4 })
			const [strike] = await strikes()
			expect(strike).toMatchObject({ kind: "clique", key_count: 0 })
			expect(await holds(strike.id)).toEqual(farm)
			expect(await councilKinds()).toEqual(["vote_clique"])
			expect(await runCliquePass(db.env, NOW + DAY)).toEqual({ cases: 0, keys: 0 })
		})

		it("an admin can ban the held keys and undo brings them back", async () => {
			const targets = (await curatorWith(6)).lyrics
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW)
			const [strike] = await strikes()
			const admin = await seedCouncilMember(db, `clique-admin-${process.pid}`)

			expect(await banHeldVoters(db.env, strike.id, admin)).toBe("banned")
			expect((await userState(farm)).every((u) => u.banned && u.ban_cohort_id === strike.id)).toBe(
				true
			)
			expect(await undoVoteStrike(db.env, strike.id, admin)).toBe("undone")
			expect((await userState(farm)).some((u) => u.banned)).toBe(false)
		})
	})
})
