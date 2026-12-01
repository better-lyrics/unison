import { config } from "@/config"
import { setBannedMany } from "@/db/bans"
import { findCohortKeys } from "@/db/vote-cohorts"
import { recordStrikes, unfinishedCohortBans } from "@/db/vote-strikes"
import { LOCK_NAMESPACE } from "@/infra/database"
import { recalculateScore } from "@/jobs/score-updater"
import {
	VOTE_INTEGRITY_LOCK,
	backfillVoteIntegrity,
	banHeldVoters,
	runCliquePass,
	runCohortDetector,
	runVoteIntegrity,
	undoVoteStrike,
} from "@/jobs/vote-integrity"
import {
	type IntegrationDb,
	scoreEveryCountedVote,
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
	opts: {
		keys: number
		dir: 1 | -1
		perKey: number
		gapSec: number
		start: number
		createdAt?: number
	}
): Promise<number[]> {
	const keys: number[] = []
	for (let k = 0; k < opts.keys; k++) {
		const key = await seedKey((opts.createdAt ?? opts.start - 5 * MINUTE) + k)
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
		"SELECT user_id FROM vote_strike_holds WHERE strike_id = $1 AND NOT acted ORDER BY user_id",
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

const LIVE = { dryRun: false }
const detect = (at = NOW) => runCohortDetector(db.env, at, LIVE)

async function ntfyTitles(run: () => Promise<unknown>): Promise<string[]> {
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null))
	const previous = process.env.NTFY_TOPIC_URL
	process.env.NTFY_TOPIC_URL = "https://ntfy.invalid/topic"
	try {
		await run()
		return fetchSpy.mock.calls.map((c) => String((c[1]?.headers as Record<string, string>).Title))
	} finally {
		process.env.NTFY_TOPIC_URL = previous
		fetchSpy.mockRestore()
	}
}

async function expectNoAction(keys: number[], run = () => detect()) {
	const result = (await run()) as { actions: unknown[] }
	expect(result.actions).toEqual([])
	expect(await strikes()).toEqual([])
	expect((await userState(keys)).some((u) => u.banned || u.discounted)).toBe(false)
}

async function attackHour(opts: {
	curators: number
	lyricsPer: number
	shuffle?: boolean
	decoys?: boolean
}): Promise<{ keys: number[]; start: number }> {
	const start = NOW - HOUR
	const targets: number[] = []
	for (let c = 0; c < opts.curators; c++)
		targets.push(...(await curatorWith(opts.lyricsPer)).lyrics)
	const created = await db.pool.query<{ id: number }>(
		`INSERT INTO users (key_id, created_at)
		SELECT 'attack-' || $1 || '-' || g, $2 + g / 3 FROM generate_series(1, 150) g RETURNING id`,
		[process.pid, start - 2 * MINUTE]
	)
	const keys = created.rows.map((r) => r.id)
	await db.pool.query(
		`INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at)
		SELECT lyric, id, -1, 0, $3 + (i - 1) * 18 + n, $3 + (i - 1) * 18 + n
		FROM (
			SELECT t.lyric, k.id, k.n, ROW_NUMBER() OVER (
				PARTITION BY k.id ORDER BY CASE WHEN $4 THEN md5(k.id || ':' || t.lyric) END, t.i
			) AS i
			FROM unnest($1::int[]) WITH ORDINALITY AS k(id, n)
			CROSS JOIN unnest($2::int[]) WITH ORDINALITY AS t(lyric, i)
		) ordered`,
		[keys, targets, start, opts.shuffle === true]
	)
	if (opts.decoys) {
		const decoys = (await curatorWith(70)).lyrics
		await db.pool.query(
			`INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at)
			SELECT d.lyric, k.id, 1, 0, $3 + (3 * d.j - 1) * 18 + k.n + 9, $3 + (3 * d.j - 1) * 18 + k.n + 9
			FROM unnest($1::int[]) WITH ORDINALITY AS k(id, n)
			CROSS JOIN unnest($2::int[]) WITH ORDINALITY AS d(lyric, j)
			WHERE d.j <= 66`,
			[keys, decoys, start]
		)
	}
	await db.pool.query("ANALYZE votes")
	return { keys, start }
}

async function expectAttackBanned(
	attack: { keys: number[]; start: number },
	timeRead = false
): Promise<void> {
	const began = Date.now()
	if (timeRead) await findCohortKeys(db.env, NOW)
	const readMs = Date.now() - began
	for (let tick = 1; tick <= 12; tick++) await detect(attack.start + tick * 5 * MINUTE)

	expect(readMs).toBeLessThan(3000)
	const state = await userState(attack.keys)
	expect(state.filter((u) => u.banned).length).toBeGreaterThanOrEqual(130)
	const held = await db.pool.query<{ user_id: number }>(
		"SELECT DISTINCT user_id FROM vote_strike_holds WHERE NOT acted AND user_id = ANY($1::int[])",
		[attack.keys]
	)
	const heldIds = new Set(held.rows.map((r) => r.user_id))
	expect(state.filter((u) => !u.banned).every((u) => heldIds.has(u.id))).toBe(true)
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
		await db.pool.query("DELETE FROM key_origins")
		await wipeRevisionData(db)
	})

	describe("downvote cohorts", () => {
		scoreEveryCountedVote()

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

			const result = await detect()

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

		it("adds where the keys registered from to the cohort evidence", async () => {
			const { lyrics } = await curatorWith(20)
			const keys = await burst(lyrics, {
				keys: 20,
				dir: -1,
				perKey: 15,
				gapSec: 4,
				start: NOW - 40 * MINUTE,
			})
			await db.pool.query(
				`INSERT INTO key_origins (key_id, asn, edge)
				SELECT key_id, CASE WHEN id = ANY($2::int[]) THEN NULL ELSE 64500 END, NOT (id = ANY($2::int[]))
				FROM users WHERE id = ANY($1::int[])`,
				[keys, keys.slice(0, 3)]
			)

			await detect()

			const [strike] = await strikes()
			expect(strike.evidence[0]).toMatchObject({
				topAsn: { asn: 64500, keys: 17, share: 17 / 20 },
				noEdgeKeys: 3,
			})
		})

		it("regression: aged honest keys downvoting one lyric each of a big curator trigger nothing", async () => {
			const { lyrics } = await curatorWith(12)
			const critics: number[] = []
			for (let k = 0; k < 10; k++) {
				const key = await seedKey(NOW - 300 * DAY + k * DAY)
				await vote(key, lyrics[k], -1, NOW - 50 * MINUTE + k * 4 * MINUTE)
				critics.push(key)
			}

			await expectNoAction(critics)
		})

		it("never bans keys with standing or council members, and leaves aged ones out of the cohort", async () => {
			const { lyrics } = await curatorWith(20)
			const attackers = await burst(lyrics, {
				keys: 20,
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

			await detect()

			const state = await userState([standing, member, ...attackers])
			expect(state.filter((u) => u.banned).map((u) => u.id)).toEqual(attackers)
		})

		it("records keys that join an existing hold on the case and in the council log", async () => {
			const { lyrics } = await curatorWith(12, NOW - 30 * DAY)
			await burst(lyrics, {
				keys: 12,
				dir: 1,
				perKey: 10,
				gapSec: 3 * MINUTE,
				start: NOW - 55 * MINUTE,
			})
			await detect(NOW - 20 * MINUTE)
			const late = await burst(lyrics, {
				keys: 3,
				dir: 1,
				perKey: 10,
				gapSec: 3 * MINUTE,
				start: NOW - 40 * MINUTE,
				createdAt: NOW - 59 * MINUTE,
			})

			await detect()

			const [strike] = await strikes()
			expect(await holds(strike.id)).toEqual(expect.arrayContaining(late))
			expect(strike.evidence[0].heldCount).toBe(15)
			expect(await councilKinds()).toEqual(["vote_cohort", "vote_cohort"])
		})

		it("holds fresh council members for the council once, without paging anyone", async () => {
			const { lyrics } = await curatorWith(12)
			const members: number[] = []
			for (let k = 0; k < 10; k++) {
				const id = await seedKey(NOW - 2 * HOUR + k)
				await db.pool.query(
					"INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')",
					[id]
				)
				for (let i = 0; i < 12; i++)
					await vote(id, lyrics[(k + i) % 12], -1, NOW - 30 * MINUTE + k * 60 + i * 5)
				members.push(id)
			}

			const titles = await ntfyTitles(async () => {
				await detect()
				await detect(NOW + 5 * MINUTE)
			})

			const all = await strikes()
			expect(all).toHaveLength(1)
			expect(await holds(all[0].id)).toEqual(members)
			expect((await userState(members)).some((u) => u.banned || u.discounted)).toBe(false)
			expect(titles.filter((t) => t.includes("cohort"))).toEqual([])
		})

		it("regression: a cohort aimed at a curator never makes the curator's own later strike a repeat", async () => {
			const { curator, lyrics } = await curatorWith(12)
			await burst(lyrics, { keys: 10, dir: -1, perKey: 12, gapSec: 5, start: NOW - 30 * MINUTE })
			await detect()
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

		it("undo unbans exactly that cohort and counts its votes again", async () => {
			const { lyrics } = await curatorWith(12)
			const keys = await burst(lyrics, {
				keys: 20,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			const manual = keys[0]
			await detect()
			await db.pool.query("UPDATE users SET ban_cohort_id = NULL WHERE id = $1", [manual])
			const [strike] = await strikes()
			const admin = await seedCouncilMember(db, `cohort-admin-${process.pid}`)

			expect(await undoVoteStrike(db.env, strike.id, admin)).toBe("undone")

			const state = await userState(keys)
			expect(state.filter((u) => u.banned).map((u) => u.id)).toEqual([manual])
			expect(state.every((u) => u.ban_cohort_id === null)).toBe(true)
			const total = (await downvotes(lyrics)).reduce((a, b) => a + b, 0)
			expect(total).toBe(19 * 12)
			expect(await councilKinds()).toContain("vote_strike_undo")
		})

		it("regression: the next run does not ban a cohort the council undid", async () => {
			const { lyrics } = await curatorWith(12)
			const keys = await burst(lyrics, {
				keys: 20,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			await detect()
			const [strike] = await strikes()
			await undoVoteStrike(
				db.env,
				strike.id,
				await seedCouncilMember(db, `undo-ban-${process.pid}`)
			)

			const rerun = await detect(NOW + 5 * MINUTE)

			expect(rerun.actions).toEqual([])
			expect(await strikes()).toHaveLength(1)
			expect((await userState(keys)).some((u) => u.banned)).toBe(false)
		})

		it("regression: a live upload pass never finishes a failed vote cohort ban while vote cohorts are dry", async () => {
			const { lyrics } = await curatorWith(12)
			const keys = await burst(lyrics, {
				keys: 20,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION cohort_ban_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.id = ${keys[9]} AND NEW.banned_at IS NOT NULL THEN RAISE EXCEPTION 'blocked'; END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				"CREATE TRIGGER cohort_ban_fail BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION cohort_ban_fail()"
			)
			try {
				await detect()
			} finally {
				await db.pool.query("DROP TRIGGER IF EXISTS cohort_ban_fail ON users")
				await db.pool.query("DROP FUNCTION IF EXISTS cohort_ban_fail()")
			}

			await runCohortDetector(db.env, NOW + MINUTE, { dryRun: true, uploadDryRun: false })

			expect((await userState(keys)).some((u) => u.banned)).toBe(false)
		})

		it("regression: keys a failed ban left unbanned are banned by the next live run, never a dry one", async () => {
			const { lyrics } = await curatorWith(12)
			const keys = await burst(lyrics, {
				keys: 20,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION cohort_ban_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.id = ${keys[9]} AND NEW.banned_at IS NOT NULL THEN RAISE EXCEPTION 'blocked'; END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				"CREATE TRIGGER cohort_ban_fail BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION cohort_ban_fail()"
			)
			try {
				await detect()
			} finally {
				await db.pool.query("DROP TRIGGER IF EXISTS cohort_ban_fail ON users")
				await db.pool.query("DROP FUNCTION IF EXISTS cohort_ban_fail()")
			}
			expect((await userState(keys)).some((u) => u.banned)).toBe(false)

			await runCohortDetector(db.env, NOW + MINUTE, { dryRun: true })
			expect((await userState(keys)).some((u) => u.banned)).toBe(false)

			await detect(NOW + 5 * MINUTE)

			const [strike] = await strikes()
			expect((await userState(keys)).every((u) => u.banned && u.ban_cohort_id === strike.id)).toBe(
				true
			)
		})

		it("regression: the next run unbans keys an interrupted undo left banned, even in dry run", async () => {
			const { lyrics } = await curatorWith(12)
			const keys = await burst(lyrics, {
				keys: 20,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			await detect()
			const [strike] = await strikes()
			await db.pool.query("UPDATE vote_strikes SET undone_at = $1 WHERE id = $2", [NOW, strike.id])

			await runCohortDetector(db.env, NOW + 5 * MINUTE, { dryRun: true })

			expect((await userState(keys)).some((u) => u.banned)).toBe(false)
		})

		it("regression: an admin ban mid-run is not re-applied by the next run after the admin unbans", async () => {
			const { lyrics } = await curatorWith(12)
			const keys = await burst(lyrics, {
				keys: 20,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION midrun_ban_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.id = ${keys[19]} AND NEW.banned_at IS NOT NULL THEN RAISE EXCEPTION 'blocked'; END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				"CREATE TRIGGER midrun_ban_fail BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION midrun_ban_fail()"
			)
			try {
				await detect()
			} finally {
				await db.pool.query("DROP TRIGGER IF EXISTS midrun_ban_fail ON users")
				await db.pool.query("DROP FUNCTION IF EXISTS midrun_ban_fail()")
			}
			const { rows } = await db.pool.query<{ key_id: string }>(
				"SELECT key_id FROM users WHERE id = $1",
				[keys[0]]
			)
			await setBannedMany(db.env, [rows[0].key_id], true)
			await setBannedMany(db.env, [rows[0].key_id], false)

			await detect(NOW + 5 * MINUTE)

			const state = await userState(keys)
			expect(state[0].banned).toBe(false)
			expect(state.slice(1).every((u) => u.banned)).toBe(true)
		})

		it("regression: a retried undo unbans keys a failed first attempt left banned", async () => {
			const { lyrics } = await curatorWith(12)
			const keys = await burst(lyrics, {
				keys: 20,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			await detect()
			const [strike] = await strikes()
			await db.pool.query("UPDATE vote_strikes SET undone_at = $1 WHERE id = $2", [NOW, strike.id])

			expect(
				await undoVoteStrike(db.env, strike.id, await seedCouncilMember(db, `retry-${process.pid}`))
			).toBe("undone")
			expect((await userState(keys)).some((u) => u.banned)).toBe(false)
		})
	})

	describe("upvote cohorts", () => {
		it("regression: release-day fans voting through an album at listening pace get at most a hold", async () => {
			for (const dir of [1, -1] as const) {
				await db.pool.query("DELETE FROM council_events")
				await wipeRevisionData(db)
				const { lyrics } = await curatorWith(12, NOW - 30 * DAY)
				const fans: number[] = []
				for (let k = 0; k < 12; k++) {
					const fan = await seedKey(NOW - 58 * MINUTE + k * 4 * MINUTE)
					const tracks = 10 + (k % 3)
					for (let i = 0; i < tracks; i++) {
						await vote(fan, lyrics[i], dir, NOW - 55 * MINUTE + k * 30 + i * (180 + (i % 2) * 60))
					}
					fans.push(fan)
				}

				const titles = await ntfyTitles(() => detect())

				expect((await strikes()).every((s) => s.evidence[0].action === "hold")).toBe(true)
				expect((await userState(fans)).some((u) => u.banned || u.discounted)).toBe(false)
				expect(titles.filter((t) => t.includes("cohort"))).toEqual([])
			}
		})

		it("regression: the next run does not reopen a held ring the council dismissed", async () => {
			const { lyrics } = await curatorWith(10, NOW - 30 * DAY)
			await burst(lyrics, {
				keys: 12,
				dir: 1,
				perKey: 10,
				gapSec: 4 * MINUTE,
				start: NOW - 50 * MINUTE,
			})
			await detect()
			const [strike] = await strikes()
			expect(strike.evidence[0].action).toBe("hold")
			await undoVoteStrike(db.env, strike.id, await seedCouncilMember(db, `undo-up-${process.pid}`))

			const rerun = await detect(NOW + 5 * MINUTE)

			expect(rerun.actions).toEqual([])
			expect(await strikes()).toHaveLength(1)
		})

		it("acts only on keys created inside the cluster and holds the rest", async () => {
			const { lyrics } = await curatorWith(12, NOW - 30 * DAY)
			const cluster = await burst(lyrics, {
				keys: 20,
				dir: 1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 40 * MINUTE,
			})
			const stragglers: number[] = []
			for (let k = 0; k < 10; k++) {
				const key = await seedKey(NOW - 4 * HOUR + k)
				for (let i = 0; i < 12; i++)
					await vote(key, lyrics[i], 1, NOW - 30 * MINUTE + k * 3 + i * 5)
				stragglers.push(key)
			}

			await detect()

			expect((await userState(cluster)).every((u) => u.banned)).toBe(true)
			expect((await userState(stragglers)).some((u) => u.banned || u.discounted)).toBe(false)
			const hold = (await strikes()).find((s) => s.evidence[0].action === "hold")
			expect(hold && (await holds(hold.id))).toEqual(stragglers)
		})

		it("regression: the six-hourly ring check does not discount a cohort the council undid", async () => {
			const { lyrics } = await curatorWith(10, NOW - 2 * DAY)
			const ring = await burst(lyrics, {
				keys: 20,
				dir: 1,
				perKey: 10,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			await detect()
			const [strike] = await strikes()
			await undoVoteStrike(
				db.env,
				strike.id,
				await seedCouncilMember(db, `undo-ring-${process.pid}`)
			)

			await runVoteIntegrity(db.env, NOW + 5 * MINUTE)

			expect(await strikes()).toHaveLength(1)
			expect((await userState(ring)).some((u) => u.banned || u.discounted)).toBe(false)
		})

		it("holds a machine-paced cohort smaller than the ban floor", async () => {
			const { lyrics } = await curatorWith(12, NOW - 2 * DAY)
			const ring = await burst(lyrics, {
				keys: 12,
				dir: 1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})

			await detect()

			const [strike] = await strikes()
			expect(strike.evidence[0].action).toBe("hold")
			expect((await userState(ring)).some((u) => u.banned)).toBe(false)
		})

		it("regression: a slow fresh ring held by the cohort job is still discounted by the ring check", async () => {
			const { lyrics } = await curatorWith(10, NOW - 2 * DAY)
			const ring = await burst(lyrics, {
				keys: 12,
				dir: 1,
				perKey: 10,
				gapSec: 90,
				start: NOW - 50 * MINUTE,
			})
			await detect()
			expect((await strikes()).map((s) => s.evidence?.[0]?.action)).toEqual(["hold"])

			await runVoteIntegrity(db.env, NOW + 5 * MINUTE)

			expect((await userState(ring)).every((u) => u.discounted && !u.banned)).toBe(true)
		})

		it("bans a key cluster as one case that lists every curator it hit", async () => {
			const first = await curatorWith(12)
			const second = await curatorWith(12)
			await burst([...first.lyrics, ...second.lyrics], {
				keys: 20,
				dir: -1,
				perKey: 24,
				gapSec: 4,
				start: NOW - 40 * MINUTE,
			})

			await detect()

			const all = await strikes()
			expect(all).toHaveLength(1)
			const evidence = all[0].evidence[0] as unknown as { curators: { userId: number }[] }
			expect(evidence.curators.map((c) => c.userId).sort((a, b) => a - b)).toEqual(
				[first.curator, second.curator].sort((a, b) => a - b)
			)
		})

		it("regression: one fast honest upvoter after a banned down cohort is not banned", async () => {
			const { lyrics } = await curatorWith(12)
			await burst(lyrics, { keys: 20, dir: -1, perKey: 12, gapSec: 4, start: NOW - 50 * MINUTE })
			await detect(NOW - 30 * MINUTE)
			const other = await curatorWith(12)
			const fan = await seedKey(NOW - 50 * MINUTE + 30 * MINUTE)
			for (let i = 0; i < 12; i++) await vote(fan, other.lyrics[i], 1, NOW - 15 * MINUTE + i * 5)

			await detect()

			expect((await userState([fan]))[0].banned).toBe(false)
		})

		it("regression: an admin ban over a cohort ban is never re-applied after the admin unbans", async () => {
			const { lyrics } = await curatorWith(12)
			const keys = await burst(lyrics, {
				keys: 20,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			await detect()
			const { rows } = await db.pool.query<{ key_id: string }>(
				"SELECT key_id FROM users WHERE id = $1",
				[keys[0]]
			)
			await setBannedMany(db.env, [rows[0].key_id], true)
			await setBannedMany(db.env, [rows[0].key_id], false)

			await detect(NOW + 5 * MINUTE)

			expect((await userState([keys[0]]))[0].banned).toBe(false)
		})

		it("regression: twenty unrelated fresh users voting fast on different curators are not banned or held", async () => {
			const fans: number[] = []
			for (let k = 0; k < 20; k++) {
				const fan = await seedKey(NOW - 50 * MINUTE + k * 20)
				for (let i = 0; i < 12; i++) {
					const [lyricId] = (await curatorWith(1)).lyrics
					await vote(fan, lyricId, 1, NOW - 40 * MINUTE + k * 60 + i * 20)
				}
				fans.push(fan)
			}

			await detect()

			expect((await userState(fans)).some((u) => u.banned || u.discounted)).toBe(false)
			expect(await strikes()).toEqual([])
		})

		it("upgrades held keys to a ban once their cluster grows past the ban floor", async () => {
			const { lyrics } = await curatorWith(12)
			const early = await burst(lyrics, {
				keys: 12,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 50 * MINUTE,
			})
			await detect(NOW - 30 * MINUTE)
			expect((await userState(early)).some((u) => u.banned)).toBe(false)
			const late = await burst(lyrics, {
				keys: 10,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 20 * MINUTE,
				createdAt: NOW - 54 * MINUTE,
			})

			await detect()

			expect((await userState([...early, ...late])).every((u) => u.banned)).toBe(true)
		})

		it("bans the whole attack across the hour: 150 keys, 200 downvotes each over 10 curators", async () => {
			await expectAttackBanned(await attackHour({ curators: 10, lyricsPer: 20 }), true)
		}, 120_000)

		it("bans an attack that visits 12 curators in random order", async () => {
			await expectAttackBanned(await attackHour({ curators: 12, lyricsPer: 17, shuffle: true }))
		}, 120_000)

		it("bans an attack that visits 20 curators in random order", async () => {
			await expectAttackBanned(await attackHour({ curators: 20, lyricsPer: 10, shuffle: true }))
		}, 120_000)

		it("regression: an attack hiding behind 25% decoy upvotes is still banned", async () => {
			await expectAttackBanned(
				await attackHour({ curators: 10, lyricsPer: 20, shuffle: true, decoys: true })
			)
		}, 120_000)

		it("bans a machine-paced ring", async () => {
			const { lyrics } = await curatorWith(10, NOW - 2 * DAY)
			const ring = await burst(lyrics, {
				keys: 20,
				dir: 1,
				perKey: 10,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})

			await detect()

			expect((await userState(ring)).every((u) => u.banned && !u.discounted)).toBe(true)
		})

		it("catches a ring spread over many fresh submitter accounts created together", async () => {
			const targets: number[] = []
			for (let i = 0; i < 15; i++) {
				const submitter = await seedKey(NOW - 3 * HOUR + i * MINUTE)
				targets.push(await lyric(submitter))
			}
			const ring: number[] = []
			for (let k = 0; k < 20; k++) {
				const key = await seedKey(NOW - HOUR + k)
				for (let i = 0; i < 12; i++) {
					await vote(
						key,
						targets[(k * 5 + i) % targets.length],
						1,
						NOW - 40 * MINUTE + k * 30 + i * 3
					)
				}
				ring.push(key)
			}

			await detect()

			expect((await userState(ring)).every((u) => u.banned)).toBe(true)
		})

		it("regression: aged honest fans upvoting twice in quick succession trigger nothing", async () => {
			const { lyrics } = await curatorWith(4)
			const fans: number[] = []
			for (let k = 0; k < 10; k++) {
				const fan = await seedKey(NOW - 200 * DAY + k * DAY)
				const at = NOW - 50 * MINUTE + k * 3 * MINUTE
				await vote(fan, lyrics[0], 1, at)
				await vote(fan, lyrics[1], 1, at + 20)
				fans.push(fan)
			}

			await expectNoAction(fans)
		})

		it("regression: new users with three upvotes each, one on a big curator, trigger nothing", async () => {
			const big = await curatorWith(12)
			const others: number[] = []
			for (let i = 0; i < 24; i++) others.push(...(await curatorWith(1)).lyrics)
			const fans: number[] = []
			for (let k = 0; k < 12; k++) {
				const fan = await seedKey(NOW - 50 * MINUTE + k * 4 * MINUTE)
				const at = NOW - 48 * MINUTE + k * 4 * MINUTE
				await vote(fan, big.lyrics[k], 1, at)
				await vote(fan, others[2 * k], 1, at + 3 * MINUTE)
				await vote(fan, others[2 * k + 1], 1, at + 7 * MINUTE)
				fans.push(fan)
			}

			await expectNoAction(fans)
		})

		it("regression: new users whose one vote on a big curator is a downvote trigger nothing", async () => {
			const big = await curatorWith(12)
			const others: number[] = []
			for (let i = 0; i < 24; i++) others.push(...(await curatorWith(1)).lyrics)
			const fans: number[] = []
			for (let k = 0; k < 12; k++) {
				const fan = await seedKey(NOW - 50 * MINUTE + k * 4 * MINUTE)
				const at = NOW - 48 * MINUTE + k * 4 * MINUTE
				await vote(fan, big.lyrics[k], -1, at)
				await vote(fan, others[2 * k], 1, at + 3 * MINUTE)
				await vote(fan, others[2 * k + 1], 1, at + 7 * MINUTE)
				fans.push(fan)
			}

			await expectNoAction(fans)
		})

		it("regression: new users upvoting three lyrics of one curator seconds apart trigger nothing", async () => {
			const { lyrics } = await curatorWith(3)
			const fans: number[] = []
			for (let k = 0; k < 10; k++) {
				const fan = await seedKey(NOW - 40 * MINUTE + k * MINUTE)
				for (let i = 0; i < 3; i++)
					await vote(fan, lyrics[i], 1, NOW - 35 * MINUTE + k * MINUTE + i * 15)
				fans.push(fan)
			}

			await expectNoAction(fans)
		})

		it("regression: twelve honest fans of one curator who signed up over the day trigger nothing", async () => {
			const { lyrics } = await curatorWith(6)
			const fans: number[] = []
			for (let k = 0; k < 12; k++) {
				const fan = await seedKey(NOW - 23 * HOUR + k * 2 * HOUR - 10 * MINUTE)
				for (let i = 0; i < 3; i++) {
					await vote(fan, lyrics[(k + i) % 6], 1, NOW - 55 * MINUTE + k * 4 * MINUTE + i * 40)
				}
				fans.push(fan)
			}

			await expectNoAction(fans)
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

		await expectNoAction(fans)
	})

	it("in dry run, reports what it would do and changes nothing", async () => {
		const { lyrics } = await curatorWith(12)
		const keys = await burst(lyrics, {
			keys: 20,
			dir: -1,
			perKey: 12,
			gapSec: 5,
			start: NOW - 30 * MINUTE,
		})
		let result: Awaited<ReturnType<typeof runCohortDetector>> | null = null

		const titles = await ntfyTitles(async () => {
			result = await runCohortDetector(db.env, NOW, { dryRun: true })
		})

		expect(result).toMatchObject({ dryRun: true, actions: [{ action: "ban", keys: 20 }] })
		expect(titles.filter((t) => t.includes("dry run"))).toHaveLength(1)
		expect(await strikes()).toEqual([])
		expect(await councilKinds()).toEqual([])
		expect((await userState(keys)).some((u) => u.banned)).toBe(false)
	})

	it("regression: a vote budget lock never blocks the cohort job", async () => {
		const holder = await db.pool.connect()
		try {
			await holder.query("BEGIN")
			await holder.query("SELECT pg_advisory_xact_lock($1::int, 1)", [LOCK_NAMESPACE.voteBudget])
			expect((await detect()).skipped).toBe(false)
		} finally {
			await holder.query("COMMIT")
			holder.release()
		}
	})

	it("skips a run while the vote integrity job holds the lock", async () => {
		const { lyrics } = await curatorWith(12)
		await burst(lyrics, { keys: 10, dir: -1, perKey: 12, gapSec: 4, start: NOW - 20 * MINUTE })
		const holder = await db.pool.connect()
		try {
			await holder.query("BEGIN")
			await holder.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", VOTE_INTEGRITY_LOCK)
			expect((await detect()).skipped).toBe(true)
		} finally {
			await holder.query("COMMIT")
			holder.release()
		}
		expect(await strikes()).toEqual([])
	})

	it("alerts on fresh-key volume once an hour and on every new cohort", async () => {
		const { lyrics } = await curatorWith(20)
		await burst(lyrics, { keys: 30, dir: -1, perKey: 15, gapSec: 4, start: NOW - 40 * MINUTE })

		const titles = await ntfyTitles(async () => {
			await detect()
			await detect(NOW + 5 * MINUTE)
		})

		expect(titles.filter((t) => t.includes("volume"))).toHaveLength(1)
		expect(titles.filter((t) => t.includes("cohort"))).toHaveLength(1)
	})

	it("pages at most once an hour for the same curator", async () => {
		const { lyrics } = await curatorWith(12)
		await burst(lyrics, { keys: 20, dir: -1, perKey: 12, gapSec: 4, start: NOW - 50 * MINUTE })

		const titles = await ntfyTitles(async () => {
			await detect()
			await burst(lyrics, { keys: 20, dir: -1, perKey: 12, gapSec: 4, start: NOW - 20 * MINUTE })
			await detect(NOW + 5 * MINUTE)
		})

		expect(await strikes()).toHaveLength(2)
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

			const result = await runCliquePass(db.env, NOW, LIVE)

			expect(result).toEqual({ cases: 1, keys: 4 })
			const [strike] = await strikes()
			expect(strike).toMatchObject({ kind: "clique", key_count: 0 })
			expect(await holds(strike.id)).toEqual(farm)
			expect(await councilKinds()).toEqual(["vote_clique"])
			expect(await runCliquePass(db.env, NOW + DAY, LIVE)).toEqual({ cases: 0, keys: 0 })
		})

		it("regression: votes on crowded lyrics still count toward each key's overlap", async () => {
			const shared = (await curatorWith(5)).lyrics
			const crowded = (await curatorWith(8)).lyrics
			const crowd = await db.pool.query<{ id: number }>(
				`INSERT INTO users (key_id, created_at)
				SELECT 'crowd-' || $1 || '-' || g, $2 FROM generate_series(1, $3) g RETURNING id`,
				[process.pid, NOW - 300 * DAY, config.voteIntegrity.clique.fanOutCap + 1]
			)
			for (const id of crowded) {
				await db.pool.query(
					`INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at)
					SELECT $1, unnest($2::int[]), 1, 0, $3, $3`,
					[id, crowd.rows.map((r) => r.id), NOW - 5 * DAY]
				)
			}
			const fans: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of shared.entries()) await vote(key, id, 1, NOW - 20 * DAY + i * DAY)
				for (const [i, id] of crowded.entries()) await vote(key, id, -1, NOW - 10 * DAY + i * HOUR)
				fans.push(key)
			}

			expect(await runCliquePass(db.env, NOW, LIVE)).toEqual({ cases: 0, keys: 0 })
		})

		it("an admin can ban the held keys, undo brings them back and the case stays closed", async () => {
			const targets = (await curatorWith(6)).lyrics
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW, LIVE)
			const [strike] = await strikes()
			const admin = await seedCouncilMember(db, `clique-admin-${process.pid}`)

			expect(await banHeldVoters(db.env, strike.id, admin)).toBe("banned")
			expect((await userState(farm)).every((u) => u.banned && u.ban_cohort_id === strike.id)).toBe(
				true
			)
			expect(await undoVoteStrike(db.env, strike.id, admin)).toBe("undone")
			expect((await userState(farm)).some((u) => u.banned)).toBe(false)
			expect(await runCliquePass(db.env, NOW + DAY, LIVE)).toMatchObject({ cases: 0 })
		})

		it("regression: banning held keys again never re-bans a key an admin unbanned", async () => {
			const targets = (await curatorWith(6)).lyrics
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW, LIVE)
			const [strike] = await strikes()
			const admin = await seedCouncilMember(db, `reban-${process.pid}`)
			await banHeldVoters(db.env, strike.id, admin)
			const { rows } = await db.pool.query<{ key_id: string }>(
				"SELECT key_id FROM users WHERE id = $1",
				[farm[0]]
			)
			await setBannedMany(db.env, [rows[0].key_id], false)

			expect(await banHeldVoters(db.env, strike.id, admin)).toBe("nothing_held")
			expect((await userState([farm[0]]))[0].banned).toBe(false)
		})

		it("regression: a cohort ban never re-bans a key an admin unbanned from that case", async () => {
			const targets = (await curatorWith(6)).lyrics
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW, LIVE)
			const [strike] = await strikes()
			await banHeldVoters(db.env, strike.id, await seedCouncilMember(db, `released-${process.pid}`))
			const { rows } = await db.pool.query<{ key_id: string }>(
				"SELECT key_id FROM users WHERE id = $1",
				[farm[0]]
			)
			await setBannedMany(db.env, [rows[0].key_id], false)

			await setBannedMany(db.env, [rows[0].key_id], true, { cohortId: strike.id })

			expect((await userState([farm[0]]))[0].banned).toBe(false)
		})

		it("regression: an admin ban and unban of a held key keeps it out of a later held-key ban", async () => {
			const targets = (await curatorWith(6)).lyrics
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW, LIVE)
			const [strike] = await strikes()
			const { rows } = await db.pool.query<{ key_id: string }>(
				"SELECT key_id FROM users WHERE id = $1",
				[farm[0]]
			)
			await setBannedMany(db.env, [rows[0].key_id], true)
			await setBannedMany(db.env, [rows[0].key_id], false)

			await banHeldVoters(db.env, strike.id, await seedCouncilMember(db, `nb-${process.pid}`))

			expect((await userState(farm)).map((u) => u.banned)).toEqual([false, true, true])
		})

		it("regression: a held ban that failed can be retried from the dashboard", async () => {
			const targets = (await curatorWith(6)).lyrics
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW, LIVE)
			const [strike] = await strikes()
			const admin = await seedCouncilMember(db, `retry-held-${process.pid}`)
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION held_retry_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.id = ${farm[2]} AND NEW.banned_at IS NOT NULL THEN RAISE EXCEPTION 'blocked'; END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				"CREATE TRIGGER held_retry_fail BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION held_retry_fail()"
			)
			try {
				await expect(banHeldVoters(db.env, strike.id, admin)).rejects.toThrow("blocked")
			} finally {
				await db.pool.query("DROP TRIGGER IF EXISTS held_retry_fail ON users")
				await db.pool.query("DROP FUNCTION IF EXISTS held_retry_fail()")
			}

			expect(await banHeldVoters(db.env, strike.id, admin)).toBe("banned")
			expect((await userState(farm)).every((u) => u.banned)).toBe(true)
		})

		it("regression: a held ban that failed partway is finished by the next run", async () => {
			const targets = (await curatorWith(6)).lyrics
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW, LIVE)
			const [strike] = await strikes()
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION held_ban_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.id = ${farm[2]} AND NEW.banned_at IS NOT NULL THEN RAISE EXCEPTION 'blocked'; END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				"CREATE TRIGGER held_ban_fail BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION held_ban_fail()"
			)
			try {
				await expect(
					banHeldVoters(db.env, strike.id, await seedCouncilMember(db, `hb-${process.pid}`))
				).rejects.toThrow("blocked")
			} finally {
				await db.pool.query("DROP TRIGGER IF EXISTS held_ban_fail ON users")
				await db.pool.query("DROP FUNCTION IF EXISTS held_ban_fail()")
			}

			await runCohortDetector(db.env, NOW, { dryRun: true })

			expect((await userState(farm)).every((u) => u.banned && u.ban_cohort_id === strike.id)).toBe(
				true
			)
		})

		it("regression: banning held keys skips a key an admin released from another case", async () => {
			const targets = (await curatorWith(6)).lyrics
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW, LIVE)
			const [strike] = await strikes()
			const other = await db.pool.query<{ id: number }>(
				`INSERT INTO vote_strikes (submitter_id, kind, key_count, vote_count, repeat, backfill)
				VALUES ($1, 'cohort', 1, 10, FALSE, FALSE) RETURNING id`,
				[farm[1]]
			)
			await db.pool.query(
				"INSERT INTO vote_strike_holds (strike_id, user_id, acted, released) VALUES ($1, $2, TRUE, TRUE)",
				[other.rows[0].id, farm[0]]
			)

			await banHeldVoters(db.env, strike.id, await seedCouncilMember(db, `rel-${process.pid}`))

			expect((await userState(farm)).map((u) => u.banned)).toEqual([false, true, true])
		})

		it("regression: a key cleared from a clique case is still struck for a later serial farm", async () => {
			const { curator, lyrics } = await curatorWith(12, NOW - 100 * DAY)
			const created = NOW - 3 * DAY
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(created + k)
				for (let i = 0; i < 6; i++) await vote(key, lyrics[i], 1, created + 60 + i * HOUR + k)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW - 2 * DAY, LIVE)
			const [clique] = await strikes()
			await undoVoteStrike(
				db.env,
				clique.id,
				await seedCouncilMember(db, `clear-${process.pid}`),
				NOW - 2 * DAY
			)
			for (let i = 6; i < 12; i++) await vote(farm[0], lyrics[i], 1, NOW - HOUR + (i - 6) * 30)

			await runVoteIntegrity(db.env, NOW)

			const struck = (await strikes()).filter((s) => s.kind !== "clique")
			expect(struck.map((s) => s.submitter_id)).toEqual([curator])
			expect((await userState([farm[0]]))[0].discounted).toBe(true)
		})

		it("regression: banning held keys skips keys with standing", async () => {
			const targets = (await curatorWith(6)).lyrics
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW, LIVE)
			const [strike] = await strikes()
			await db.pool.query("UPDATE users SET standing_at = $1 WHERE id = $2", [NOW, farm[0]])

			await banHeldVoters(db.env, strike.id, await seedCouncilMember(db, `stand-${process.pid}`))

			expect((await userState(farm)).map((u) => u.banned)).toEqual([false, true, true])
		})

		it("regression: a dry-run clique pass pages a clique once, not every day", async () => {
			const targets = (await curatorWith(6)).lyrics
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
			}

			const titles = await ntfyTitles(async () => {
				await runCliquePass(db.env, NOW, { dryRun: true })
				await runCliquePass(db.env, NOW + DAY, { dryRun: true })
			})

			expect(titles.filter((t) => t.includes("clique"))).toHaveLength(1)
			expect(await strikes()).toEqual([])
		})

		it("regression: a cohort ban skipped for a released key is not retried forever", async () => {
			const { lyrics } = await curatorWith(12)
			const keys = await burst(lyrics, {
				keys: 20,
				dir: -1,
				perKey: 12,
				gapSec: 5,
				start: NOW - 30 * MINUTE,
			})
			await detect()
			const [strike] = await strikes()
			const { rows } = await db.pool.query<{ key_id: string }>(
				"SELECT key_id FROM users WHERE id = $1",
				[keys[0]]
			)
			await setBannedMany(db.env, [rows[0].key_id], false)
			await db.pool.query(
				"UPDATE vote_strike_holds SET released = FALSE, released_at = NULL WHERE strike_id = $1 AND user_id = $2",
				[strike.id, keys[0]]
			)
			const other = await db.pool.query<{ id: number }>(
				`INSERT INTO vote_strikes (submitter_id, kind, key_count, vote_count, repeat, backfill)
				VALUES ($1, 'clique', 0, 0, FALSE, FALSE) RETURNING id`,
				[keys[1]]
			)
			await db.pool.query(
				"INSERT INTO vote_strike_holds (strike_id, user_id, released, released_at) VALUES ($1, $2, TRUE, $3)",
				[other.rows[0].id, keys[0], NOW]
			)

			expect(
				await unfinishedCohortBans(db.env, { liveKinds: ["cohort", "clique", "upload_cohort"] })
			).toEqual([])
		})

		it("regression: cohort and clique cases do not stop the first ring backfill", async () => {
			const targets = (await curatorWith(6)).lyrics
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
			}
			await runCliquePass(db.env, NOW, LIVE)

			expect(await backfillVoteIntegrity(db.env, NOW)).not.toBeNull()
		})

		it("regression: banning held keys of a case undone in between bans nobody", async () => {
			const targets = (await curatorWith(6)).lyrics
			const farm: number[] = []
			for (let k = 0; k < 3; k++) {
				const key = await seedKey(NOW - 300 * DAY)
				for (const [i, id] of targets.entries()) await vote(key, id, -1, NOW - 15 * DAY + i * DAY)
				farm.push(key)
			}
			await runCliquePass(db.env, NOW, LIVE)
			const [strike] = await strikes()
			const keyIds = (
				await db.pool.query<{ key_id: string }>(
					"SELECT key_id FROM users WHERE id = ANY($1::int[])",
					[farm]
				)
			).rows.map((r) => r.key_id)
			await db.pool.query("UPDATE vote_strikes SET undone_at = $1 WHERE id = $2", [NOW, strike.id])

			await setBannedMany(db.env, keyIds, true, { cohortId: strike.id })

			expect((await userState(farm)).some((u) => u.banned)).toBe(false)
		})
	})

	describe("upload cohorts", () => {
		const songVideo = (n: number) => `upVid${String(n).padStart(6, "0")}`

		const upload = (
			userId: number,
			videoId: string,
			at: number,
			song: { title: string; artist: string } = { title: videoId.toLowerCase(), artist: "artist" }
		) =>
			db.pool.query(
				`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics, format,
					sync_type, submitter_id, created_at)
				VALUES ($1, $4, $5, 180, $4, $5, 'gz', 'lrc', 'linesync', $2, $3)`,
				[videoId, userId, at, song.title, song.artist]
			)

		async function uploadRing(keys: number, videosFor: (k: number) => number[]): Promise<number[]> {
			const start = NOW - 20 * MINUTE
			const ids: number[] = []
			for (let k = 0; k < keys; k++) {
				const key = await seedKey(start + k * 5)
				for (const [i, n] of videosFor(k).entries()) {
					await upload(key, songVideo(n), start + 2 * MINUTE + i * 10 + k)
				}
				ids.push(key)
			}
			return ids
		}

		it("bans keys created together that upload the same songs, and undo brings them back", async () => {
			const keys = await uploadRing(10, (k) => [
				k < 4 ? 1 : k < 7 ? 2 : 3,
				10 + (k % 3),
				20 + (k % 2),
			])

			const result = await detect()

			expect(result.actions).toMatchObject([{ kind: "upload_cohort", action: "ban", keys: 10 }])
			const [strike] = await strikes()
			expect(strike).toMatchObject({ kind: "upload_cohort", submitter_id: keys[0], repeat: false })
			expect(strike.evidence[0]).toMatchObject({
				action: "ban",
				keyCount: 10,
				lyricCount: 30,
				uploads: { songs: 8, sameSongKeys: 5 },
			})
			expect((await userState(keys)).every((u) => u.banned && u.ban_cohort_id === strike.id)).toBe(
				true
			)
			expect(await councilKinds()).toContain("upload_cohort")

			const admin = await seedCouncilMember(db, `upload-admin-${process.pid}`)
			expect(await undoVoteStrike(db.env, strike.id, admin)).toBe("undone")
			expect((await userState(keys)).some((u) => u.banned)).toBe(false)
			expect((await detect(NOW + 5 * MINUTE)).actions).toEqual([])
		})

		it("regression: keys cleared from an upload case are still caught by a vote cohort", async () => {
			const keys = await uploadRing(20, (k) => [1, 2, 3, 10 + (k % 4)])
			await detect()
			const [upload] = await strikes()
			expect(upload.kind).toBe("upload_cohort")
			const admin = await seedCouncilMember(db, `upload-clear-${process.pid}`)
			expect(await undoVoteStrike(db.env, upload.id, admin)).toBe("undone")

			const { curator, lyrics } = await curatorWith(12)
			for (const [k, key] of keys.entries()) {
				for (let i = 0; i < 12; i++)
					await vote(key, lyrics[i], -1, NOW - 10 * MINUTE + k * 2 + i * 4)
			}
			await detect(NOW + MINUTE)

			const cohort = (await strikes()).find((s) => s.kind === "cohort")
			expect(cohort).toMatchObject({ submitter_id: curator })
			expect((await userState(keys)).every((u) => u.banned && u.ban_cohort_id === cohort?.id)).toBe(
				true
			)
		})

		const holdBlockedBans = async (keys: number[]) => {
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION cohort_ban_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.id = ANY('{${keys.join(",")}}'::int[]) AND NEW.banned_at IS NOT NULL THEN
						RAISE EXCEPTION 'blocked';
					END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				"CREATE TRIGGER cohort_ban_fail BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION cohort_ban_fail()"
			)
		}

		const dropBanBlock = async () => {
			await db.pool.query("DROP TRIGGER IF EXISTS cohort_ban_fail ON users")
			await db.pool.query("DROP FUNCTION IF EXISTS cohort_ban_fail()")
		}

		it("regression: undoing an upload case keeps the same keys' vote case hold open", async () => {
			const keys = await uploadRing(12, (k) => [1, 2, 3, 10 + (k % 4)])
			const { lyrics } = await curatorWith(12, NOW - 2 * DAY)
			for (const [k, key] of keys.entries()) {
				for (let i = 0; i < 12; i++)
					await vote(key, lyrics[i], 1, NOW - 10 * MINUTE + k * 2 + i * 5)
			}
			await detect()
			const all = await strikes()
			const voteCase = all.find((s) => s.kind === "cohort")
			const uploadCase = all.find((s) => s.kind === "upload_cohort")
			expect(voteCase?.evidence[0].action).toBe("hold")
			expect(uploadCase?.evidence[0].action).toBe("ban")
			const admin = await seedCouncilMember(db, `upload-undo-${process.pid}`)

			expect(await undoVoteStrike(db.env, uploadCase?.id ?? 0, admin)).toBe("undone")

			expect(await holds(voteCase?.id ?? 0)).toEqual(keys)
			expect(await banHeldVoters(db.env, voteCase?.id ?? 0, admin)).toBe("banned")
			expect(
				(await userState(keys)).every((u) => u.banned && u.ban_cohort_id === voteCase?.id)
			).toBe(true)
		})

		it("regression: undoing a vote cohort ban leaves the key to a standing upload case ban", async () => {
			const keys = await uploadRing(20, (k) => [1, 2, 3, 10 + (k % 4)])
			await holdBlockedBans(keys)
			try {
				await detect()
			} finally {
				await dropBanBlock()
			}
			const [uploadCase] = await strikes()
			expect(uploadCase.kind).toBe("upload_cohort")
			expect((await userState(keys)).some((u) => u.banned)).toBe(false)

			const { lyrics } = await curatorWith(12)
			for (const [k, key] of keys.entries()) {
				for (let i = 0; i < 12; i++)
					await vote(key, lyrics[i], -1, NOW - 5 * MINUTE + k * 2 + i * 4)
			}
			await runCohortDetector(db.env, NOW + MINUTE, { dryRun: false, uploadDryRun: true })
			const voteCase = (await strikes()).find((s) => s.kind === "cohort")
			expect(
				(await userState(keys)).every((u) => u.banned && u.ban_cohort_id === voteCase?.id)
			).toBe(true)

			const admin = await seedCouncilMember(db, `vote-undo-${process.pid}`)
			expect(await undoVoteStrike(db.env, voteCase?.id ?? 0, admin)).toBe("undone")
			expect((await userState(keys)).some((u) => u.banned)).toBe(false)

			await detect(NOW + 2 * MINUTE)

			expect(
				(await userState(keys)).every((u) => u.banned && u.ban_cohort_id === uploadCase.id)
			).toBe(true)
		})

		it("opens a council case for keys created together that each take a different song", async () => {
			const keys = await uploadRing(20, (k) => [100 + k])

			await detect()

			const [strike] = await strikes()
			expect(strike).toMatchObject({ kind: "upload_cohort", key_count: 0 })
			expect(strike.evidence[0]).toMatchObject({ action: "hold", heldCount: 20 })
			expect(await holds(strike.id)).toEqual(keys)
			expect((await userState(keys)).some((u) => u.banned)).toBe(false)
			expect((await detect(NOW + 5 * MINUTE)).actions).toEqual([])
			expect(await strikes()).toHaveLength(1)

			const admin = await seedCouncilMember(db, `upload-held-${process.pid}`)
			expect(await banHeldVoters(db.env, strike.id, admin)).toBe("banned")
			expect((await userState(keys)).every((u) => u.banned && u.ban_cohort_id === strike.id)).toBe(
				true
			)
		})

		it("in dry run, reports an upload cohort and changes nothing", async () => {
			const keys = await uploadRing(10, (k) => [k < 5 ? 1 : 2, 3, 4])

			const result = await runCohortDetector(db.env, NOW, { dryRun: true })

			expect(result.actions).toMatchObject([{ kind: "upload_cohort", action: "ban", keys: 10 }])
			expect(await strikes()).toEqual([])
			expect((await userState(keys)).some((u) => u.banned)).toBe(false)
		})

		it("pages upload cohorts under their own title, live and in dry run", async () => {
			await uploadRing(10, (k) => [k < 5 ? 1 : 2, 3, 4])

			const dry = await ntfyTitles(() => runCohortDetector(db.env, NOW, { dryRun: true }))
			const live = await ntfyTitles(() => detect())

			expect(dry).toContain("Unison upload cohort (dry run)")
			expect(live).toContain("Unison upload cohort")
			expect([...dry, ...live].some((t) => t.includes("vote cohort"))).toBe(false)
		})

		it("regression: a failed upload read still pages the vote cohorts found in the same run", async () => {
			const { lyrics } = await curatorWith(12)
			await burst(lyrics, { keys: 20, dir: -1, perKey: 12, gapSec: 5, start: NOW - 30 * MINUTE })
			await db.pool.query("ALTER TABLE lyrics_video_ids RENAME TO lyrics_video_ids_away")
			let result: Awaited<ReturnType<typeof runCohortDetector>> | null = null
			try {
				const titles = await ntfyTitles(async () => {
					result = await runCohortDetector(db.env, NOW, { dryRun: true })
				})
				expect(titles).toContain("Unison vote cohort (dry run)")
			} finally {
				await db.pool.query("ALTER TABLE lyrics_video_ids_away RENAME TO lyrics_video_ids")
			}
			expect(result).toMatchObject({ actions: [{ kind: "cohort", action: "ban", keys: 20 }] })
		})

		it("links the same song uploaded under different videos", async () => {
			const start = NOW - 20 * MINUTE
			const keys: number[] = []
			for (let k = 0; k < 10; k++) {
				const key = await seedKey(start + k * 5)
				await upload(key, songVideo(500 + k), start + 2 * MINUTE + k, {
					title: "paper harbour nova lights",
					artist: "nova lights",
				})
				await upload(key, songVideo(600 + k), start + 3 * MINUTE + k, {
					title: "glass orchard",
					artist: "nova lights",
				})
				await upload(key, songVideo(700 + k), start + 4 * MINUTE + k, {
					title: "tin lanterns",
					artist: "nova lights",
				})
				keys.push(key)
			}

			const result = await detect()

			expect(result.actions).toMatchObject([{ kind: "upload_cohort", action: "ban", keys: 10 }])
			const [strike] = await strikes()
			expect(strike.evidence[0]).toMatchObject({ uploads: { songs: 3, sameSongKeys: 10 } })
		})

		it("regression: titles of artists whose names normalise to nothing never link songs", async () => {
			const start = NOW - 20 * MINUTE
			const keys: number[] = []
			for (let k = 0; k < 10; k++) {
				const key = await seedKey(start + k * 5)
				for (let i = 0; i < 3; i++) {
					await upload(key, songVideo(800 + k * 3 + i), start + 2 * MINUTE + k * 3 + i, {
						title: "feat",
						artist: "",
					})
				}
				keys.push(key)
			}

			await expectNoAction(keys)
		})

		it("regression: new users uploading through an ordinary hour and busy curators trigger nothing", async () => {
			const fresh: number[] = []
			for (let k = 0; k < 4; k++) {
				const key = await seedKey(NOW - 50 * MINUTE + k * 12 * MINUTE)
				await upload(key, songVideo(k === 3 ? 1 : 200 + k), NOW - 45 * MINUTE + k * 12 * MINUTE)
				fresh.push(key)
			}
			const regulars: number[] = []
			for (let k = 0; k < 10; k++) {
				const key = await seedKey(NOW - 200 * DAY + k)
				for (let i = 0; i < 5; i++)
					await upload(key, songVideo(1 + i), NOW - 30 * MINUTE + k * 10 + i)
				regulars.push(key)
			}

			await expectNoAction([...fresh, ...regulars])
		})
	})
})
