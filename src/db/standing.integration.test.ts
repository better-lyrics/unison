import { config } from "@/config"
import { setBannedMany } from "@/db/bans"
import { confirmedEarlyVotesSql, refreshStanding } from "@/db/standing"
import { castVote } from "@/db/votes"
import { prepareStanding, recalculateScore, updateScores } from "@/jobs/score-updater"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedCouncilMember,
	seedUser,
	wipeRevisionData,
} from "@/test/integration-harness"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const T0 = 1_790_000_000

describeIntegration("standing (integration)", () => {
	let db: IntegrationDb
	let seq = 0

	const user = (): Promise<number> => seedUser(db, `standing-${++seq}`)

	async function lyric(submitterId: number): Promise<number> {
		const { rows } = await db.pool.query<{ id: number }>(
			`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics, format,
				sync_type, submitter_id)
			 VALUES ($1, 'Song', 'Artist', 180, 'song', 'artist', 'gz', 'lrc', 'linesync', $2)
			 RETURNING id`,
			[`STAND${String(++seq).padStart(6, "0")}`, submitterId]
		)
		return rows[0].id
	}

	const vote = (lyricsId: number, userId: number, value: 1 | -1, at: number) =>
		db.pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at) VALUES ($1, $2, $3, 0, $4, $4)",
			[lyricsId, userId, value, at]
		)

	async function confirm(lyricsId: number, value: 1 | -1) {
		await vote(lyricsId, await seedCouncilMember(db, `council-${++seq}`), value, T0 + 5000)
		await recalculateScore(db.env, lyricsId)
	}

	async function consensusOn(
		lyricsId: number,
		voters: number[],
		value: 1 | -1,
		from = T0,
		confirmed = true
	) {
		for (const [i, voter] of voters.entries()) await vote(lyricsId, voter, value, from + i)
		await recalculateScore(db.env, lyricsId)
		if (confirmed) await confirm(lyricsId, value)
	}

	const hasStanding = async (userId: number): Promise<boolean> =>
		(await db.pool.query("SELECT standing_at FROM users WHERE id = $1", [userId])).rows[0]
			.standing_at !== null

	async function earnerGroups(groups: number, lyricsEach: number): Promise<number[]> {
		const keys: number[] = []
		for (let g = 0; g < groups; g++) {
			const group = []
			for (let i = 0; i < config.standing.earlyVoters; i++) group.push(await user())
			for (let s = 0; s < lyricsEach; s++) await consensusOn(await lyric(await user()), group, 1)
			keys.push(...group)
		}
		return keys
	}

	const holding = async (keys: number[]): Promise<number> =>
		(
			await db.pool.query(
				"SELECT COUNT(*)::int AS n FROM users WHERE id = ANY($1::int[]) AND standing_at IS NOT NULL",
				[keys]
			)
		).rows[0].n

	const downvoteCounts = async (lyricsId: number) =>
		(await db.pool.query("SELECT downvotes, standing_down FROM lyrics WHERE id = $1", [lyricsId]))
			.rows[0]

	async function withStandingConfig(
		patch: Partial<Record<keyof typeof config.standing, number>>,
		run: () => Promise<void>
	) {
		const previous = { ...config.standing }
		Object.assign(config.standing, patch)
		try {
			await run()
		} finally {
			Object.assign(config.standing, previous)
		}
	}

	const withProbationFrom = (probationFrom: number, run: () => Promise<void>) =>
		withStandingConfig({ probationFrom }, run)

	async function standingAlerts(run: () => Promise<unknown>, status = 200): Promise<string[]> {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => new Response(null, { status }))
		const previous = process.env.NTFY_TOPIC_URL
		process.env.NTFY_TOPIC_URL = "https://ntfy.invalid/topic"
		try {
			await run()
			return fetchSpy.mock.calls
				.map((c) => String((c[1]?.headers as Record<string, string>).Title))
				.filter((title) => title === "Unison standing")
		} finally {
			process.env.NTFY_TOPIC_URL = previous
			fetchSpy.mockRestore()
		}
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
		await db.pool.query("UPDATE users SET standing_at = NULL WHERE standing_at IS NOT NULL")
	})

	it("an early voter who agreed across two submitters gains standing, a bandwagon voter does not", async () => {
		const early = await user()
		const bandwagon = await user()
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			const crowd = []
			for (let i = 0; i < config.standing.earlyVoters - 1; i++) crowd.push(await user())
			await consensusOn(target, [early, ...crowd], 1)
			await vote(target, bandwagon, 1, T0 + 1000)
			await recalculateScore(db.env, target)
		}

		const { flipped } = await refreshStanding(db.env)

		expect(flipped).toContain(early)
		expect(await hasStanding(early)).toBe(true)
		expect(await hasStanding(bandwagon)).toBe(false)
	})

	it("counts a vote cast after consensus as early while it is among the first earlyVoters", async () => {
		const late = await user()
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await consensusOn(target, [await user(), await user(), await user()], 1)
			await vote(target, late, 1, T0 + 1000)
			await recalculateScore(db.env, target)
		}

		await refreshStanding(db.env)

		expect(await hasStanding(late)).toBe(true)
	})

	it("earns nothing by agreeing early with a verdict no standing voter confirmed", async () => {
		const voter = await user()
		for (let s = 0; s < 2; s++) {
			await consensusOn(
				await lyric(await user()),
				[voter, await user(), await user()],
				1,
				T0,
				false
			)
		}

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(false)
	})

	it("gains standing once a standing voter later confirms the verdicts it agreed with early", async () => {
		const voter = await user()
		const targets = []
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await consensusOn(target, [voter, await user(), await user()], 1, T0, false)
			targets.push(target)
		}
		await refreshStanding(db.env)
		expect(await hasStanding(voter)).toBe(false)

		for (const target of targets) await confirm(target, 1)
		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(true)
	})

	it("treats a sealed lyric as a confirmed positive verdict", async () => {
		const voter = await user()
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await vote(target, voter, 1, T0)
			await db.pool.query("UPDATE lyrics SET committee_approved_at = $2 WHERE id = $1", [
				target,
				T0 + 10,
			])
		}

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(true)
	})

	it("regression: a vote counted after the seal earns no credit from it", async () => {
		const voter = await user()
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await db.pool.query("UPDATE lyrics SET committee_approved_at = $2 WHERE id = $1", [
				target,
				T0 - 10,
			])
			await vote(target, voter, 1, T0)
		}

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(false)
	})

	it("regression: a vote changed to match the seal after it was sealed earns no credit from it", async () => {
		const voter = await user()
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await vote(target, voter, -1, T0)
			await db.pool.query("UPDATE lyrics SET committee_approved_at = $2 WHERE id = $1", [
				target,
				T0 + 10,
			])
			await db.pool.query(
				"UPDATE votes SET vote = 1, created_at = $3 WHERE lyrics_id = $1 AND user_id = $2",
				[target, voter, T0 + 20]
			)
		}

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(false)
	})

	it("regression: a vote changed to match the seal after it was sealed counts as a miss", async () => {
		const voter = await user()
		const seal = (target: number) =>
			db.pool.query("UPDATE lyrics SET committee_approved_at = $2 WHERE id = $1", [target, T0 + 10])
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await vote(target, voter, 1, T0)
			await seal(target)
		}
		const changed = await lyric(await user())
		await vote(changed, voter, -1, T0)
		await seal(changed)
		await db.pool.query(
			"UPDATE votes SET vote = 1, created_at = $3 WHERE lyrics_id = $1 AND user_id = $2",
			[changed, voter, T0 + 20]
		)

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(false)
	})

	it("regression: a vote changed to match the consensus after it was confirmed counts as a miss", async () => {
		const voter = await user()
		for (let s = 0; s < 2; s++) {
			await consensusOn(await lyric(await user()), [voter, await user(), await user()], 1)
		}
		const changed = await lyric(await user())
		await vote(changed, voter, -1, T0)
		await consensusOn(changed, [await user(), await user(), await user(), await user()], 1, T0 + 1)
		await db.pool.query(
			"UPDATE votes SET vote = 1, created_at = $3 WHERE lyrics_id = $1 AND user_id = $2",
			[changed, voter, T0 + 6000]
		)
		await recalculateScore(db.env, changed)

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(false)
	})

	it("regression: a confirmer after a late vote change does not turn the miss into credit", async () => {
		const voter = await user()
		for (let s = 0; s < 2; s++) {
			await consensusOn(await lyric(await user()), [voter, await user(), await user()], 1)
		}
		const changed = await lyric(await user())
		await vote(changed, voter, -1, T0)
		await consensusOn(changed, [await user(), await user(), await user(), await user()], 1, T0 + 1)
		await db.pool.query(
			"UPDATE votes SET vote = 1, created_at = $3 WHERE lyrics_id = $1 AND user_id = $2",
			[changed, voter, T0 + 6000]
		)
		await vote(changed, await seedCouncilMember(db, `council-${++seq}`), 1, T0 + 7000)
		await recalculateScore(db.env, changed)

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(false)
	})

	it("regression: a vote changed after a council member changed theirs counts as a miss", async () => {
		const voter = await user()
		for (let s = 0; s < 2; s++) {
			await consensusOn(await lyric(await user()), [voter, await user(), await user()], 1)
		}
		const changed = await lyric(await user())
		const member = await seedCouncilMember(db, `council-${++seq}`)
		await vote(changed, member, -1, T0)
		await vote(changed, voter, -1, T0 + 1)
		const change = (userId: number, at: number) =>
			db.pool.query(
				"UPDATE votes SET vote = 1, created_at = $3 WHERE lyrics_id = $1 AND user_id = $2",
				[changed, userId, at]
			)
		await change(member, T0 + 2)
		await change(voter, T0 + 3)
		await consensusOn(changed, [await user(), await user(), await user(), await user()], 1, T0 + 4)

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(false)
	})

	it("regression: a changed vote held by the downvote budget still counts as a miss", async () => {
		const voter = await user()
		for (let s = 0; s < 2; s++) {
			await consensusOn(await lyric(await user()), [voter, await user(), await user()], 1)
		}
		const target = await lyric(await user())
		await vote(target, voter, 1, T0)
		await consensusOn(target, [await user(), await user(), await user(), await user()], -1, T0 + 1)
		for (let i = 0; i < config.voteBudget.down; i++) {
			await castVote(db.env, await lyric(await user()), voter, -1)
		}

		const { countsAt } = await castVote(db.env, target, voter, -1)
		expect(countsAt).toBeGreaterThan(Date.now() / 1000)

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(false)
	})

	it("grows standing outward from the council in one refresh", async () => {
		const first = await user()
		const second = await user()
		const firstRound = []
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await consensusOn(target, [first, await user(), await user()], 1)
			firstRound.push(target)
		}
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await consensusOn(target, [second, await user(), await user()], 1, T0, false)
			await vote(target, first, 1, T0 + 6000)
			await recalculateScore(db.env, target)
		}

		const { passes } = await refreshStanding(db.env)

		expect(await hasStanding(first)).toBe(true)
		expect(await hasStanding(second)).toBe(true)
		expect(passes).toBeGreaterThanOrEqual(3)
	})

	it("regression: keys with no record that create a downvote consensus on low-vote curators earn nothing and hide nothing", async () => {
		const curators = [await user(), await user()]
		const targets: number[] = []
		for (const curator of curators) {
			for (let i = 0; i < 3; i++) {
				const target = await lyric(curator)
				await vote(target, await user(), 1, T0 - 100)
				await recalculateScore(db.env, target)
				targets.push(target)
			}
		}
		const keys: number[] = []
		for (let k = 0; k < 8; k++) keys.push(await user())
		await db.pool.query("UPDATE users SET created_at = $1 WHERE id = ANY($2::int[])", [
			T0 - 100 * 86400,
			keys,
		])
		for (const key of keys) for (const target of targets) await castVote(db.env, target, key, -1)

		await updateScores(db.env)
		for (const target of targets) await recalculateScore(db.env, target)
		await updateScores(db.env)

		const { rows } = await db.pool.query(
			`SELECT
				(SELECT COUNT(*)::int FROM users WHERE id = ANY($1::int[]) AND standing_at IS NOT NULL) AS standing,
				(SELECT COUNT(*)::int FROM users WHERE id = ANY($1::int[]) AND reputation > $3) AS raised,
				(SELECT COUNT(*)::int FROM contribution_events WHERE user_id = ANY($1::int[]) AND kind = 'consensus-vote') AS xp,
				(SELECT COUNT(*)::int FROM lyrics WHERE id = ANY($2::int[]) AND vote_hidden_since IS NOT NULL) AS hidden,
				(SELECT COUNT(*)::int FROM report_cases WHERE lyrics_id = ANY($2::int[]) AND source = 'votes' AND status = 'open') AS cases`,
			[keys, targets, config.reputation.default]
		)
		expect(rows[0]).toEqual({
			standing: 0,
			raised: 0,
			xp: 0,
			hidden: 0,
			cases: Math.min(targets.length, config.voteBudget.down),
		})
	}, 60_000)

	it("judges agreement by the lyric's current verdict, so a ban restores what a downvote burst took", async () => {
		const honest = await user()
		const targets = []
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await consensusOn(target, [honest, await user(), await user()], 1)
			targets.push(target)
		}
		await refreshStanding(db.env)
		expect(await hasStanding(honest)).toBe(true)

		const burst: string[] = []
		for (let k = 0; k < 20; k++) {
			const key = `burst-${++seq}`
			const id = await seedUser(db, key)
			await db.pool.query("UPDATE users SET standing_at = 1 WHERE id = $1", [id])
			burst.push(key)
			for (const target of targets) await vote(target, id, -1, T0 + 9000 + k)
		}
		for (const target of targets) await recalculateScore(db.env, target)
		await refreshStanding(db.env)
		expect(await hasStanding(honest)).toBe(false)

		await setBannedMany(db.env, burst, true)
		await refreshStanding(db.env)

		expect(await hasStanding(honest)).toBe(true)
	})

	it("regression: a held vote ranks by when it starts to count, not when it was cast", async () => {
		const target = await lyric(await user())
		const held = await user()
		await db.pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at, counts_at) VALUES ($1, $2, 1, 0, $3, $3, $4)",
			[target, held, T0, T0 + 1000]
		)
		const honest = []
		for (let i = 0; i < config.standing.earlyVoters; i++) honest.push(await user())
		await consensusOn(target, honest, 1, T0 + 1)

		const { rows } = await db.pool.query<{ user_id: number }>(
			`SELECT user_id FROM (${confirmedEarlyVotesSql()}) e WHERE lyrics_id = $1 ORDER BY user_id`,
			[target]
		)
		expect(rows.map((r) => r.user_id)).toEqual(honest)
	})

	it("regression: a standing vote cast before a downvote burst does not confirm the burst", async () => {
		const member = await seedCouncilMember(db, `council-${++seq}`)
		const keys = [await user(), await user(), await user()]
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await vote(target, member, -1, T0)
			for (const [i, key] of keys.entries()) await vote(target, key, -1, T0 + 100 + i)
			await recalculateScore(db.env, target)
		}

		await refreshStanding(db.env)

		for (const key of keys) expect(await hasStanding(key)).toBe(false)
	})

	it("needs the agreeing early votes to span two submitters", async () => {
		const submitter = await user()
		const voter = await user()
		for (let i = 0; i < 3; i++) {
			await consensusOn(await lyric(submitter), [voter, await user(), await user()], 1)
		}

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(false)
	})

	it("disagreeing early votes cancel agreeing ones", async () => {
		const voter = await user()
		for (let s = 0; s < 2; s++) {
			await consensusOn(await lyric(await user()), [voter, await user(), await user()], 1)
		}
		const against = await lyric(await user())
		await vote(against, voter, 1, T0 - 10)
		const crowd = [await user(), await user(), await user(), await user()]
		await db.pool.query("UPDATE users SET standing_at = 1 WHERE id = ANY($1::int[])", [crowd])
		await consensusOn(against, crowd, -1)

		await refreshStanding(db.env)

		expect(await hasStanding(voter)).toBe(false)
	})

	it("only the first earlyVoters counted votes are early", async () => {
		const late = await user()
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			const firstFive = []
			for (let i = 0; i < config.standing.earlyVoters; i++) firstFive.push(await user())
			for (const [i, voter] of firstFive.entries()) await vote(target, voter, 1, T0 + i)
			await vote(target, late, 1, T0 + 50)
			await recalculateScore(db.env, target)
		}

		await refreshStanding(db.env)

		expect(await hasStanding(late)).toBe(false)
	})

	it("banned and discounted voters never have standing, council members always do", async () => {
		const banned = await user()
		const discounted = await user()
		for (let s = 0; s < 2; s++) {
			await consensusOn(await lyric(await user()), [banned, discounted, await user()], 1)
		}
		await refreshStanding(db.env)
		expect(await hasStanding(banned)).toBe(true)

		await db.pool.query("UPDATE users SET banned_at = 1 WHERE id = $1", [banned])
		await db.pool.query("UPDATE users SET votes_discounted_at = 1 WHERE id = $1", [discounted])
		const member = await user()
		await db.pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')", [
			member,
		])

		const { flipped } = await refreshStanding(db.env)

		expect(await hasStanding(banned)).toBe(false)
		expect(await hasStanding(discounted)).toBe(false)
		expect(await hasStanding(member)).toBe(true)
		expect(flipped.sort()).toEqual([banned, discounted, member].sort())
	})

	it("marks every live lyric a flipped user voted on for a recalc in the same write", async () => {
		const voter = await user()
		const targets = []
		for (let s = 0; s < 2; s++) {
			const target = await lyric(await user())
			await consensusOn(target, [voter, await user(), await user()], 1)
			targets.push(target)
		}

		await refreshStanding(db.env)

		const { rows } = await db.pool.query(
			"SELECT COUNT(*)::int AS n FROM lyrics WHERE id = ANY($1::int[]) AND score_gen <> score_done_gen",
			[targets]
		)
		expect(rows[0].n).toBe(targets.length)
	})

	it("prepareStanding leaves every flipped lyric recalculated and reputations refreshed", async () => {
		const voter = await user()
		for (let s = 0; s < 2; s++) {
			await consensusOn(await lyric(await user()), [voter, await user(), await user()], 1)
		}

		await prepareStanding(db.env)

		const dirty = await db.pool.query(
			"SELECT COUNT(*)::int AS n FROM lyrics WHERE score_gen <> score_done_gen AND deleted_at IS NULL"
		)
		expect(dirty.rows[0].n).toBe(0)
		const rep = await db.pool.query("SELECT reputation FROM users WHERE id = $1", [voter])
		expect(Number(rep.rows[0].reputation)).toBeGreaterThan(config.reputation.default)
	})

	it("leaves an unchanged standing alone and reports no flip", async () => {
		const member = await user()
		await db.pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')", [
			member,
		])
		await refreshStanding(db.env)
		const before = (await db.pool.query("SELECT standing_at FROM users WHERE id = $1", [member]))
			.rows[0].standing_at

		expect((await refreshStanding(db.env)).flipped).toEqual([])
		const after = (await db.pool.query("SELECT standing_at FROM users WHERE id = $1", [member]))
			.rows[0].standing_at
		expect(after).toBe(before)
	})

	it("a flipped vote keeps the time it was first cast", async () => {
		const target = await lyric(await user())
		const voter = await user()
		await castVote(db.env, target, voter, 1)
		await db.pool.query(
			"UPDATE votes SET first_cast_at = $3, created_at = $3 WHERE lyrics_id = $1 AND user_id = $2",
			[target, voter, T0]
		)

		await castVote(db.env, target, voter, -1)

		const { rows } = await db.pool.query(
			"SELECT first_cast_at, created_at FROM votes WHERE lyrics_id = $1 AND user_id = $2",
			[target, voter]
		)
		expect(rows[0].first_cast_at).toBe(T0)
		expect(rows[0].created_at).toBeGreaterThan(T0)
	})

	it("grants at most maxNew new keys a window, highest net first, and keeps existing holders", async () => {
		const { maxNew, earlyVoters } = config.standing
		const strong = await earnerGroups(1, 3)
		const [holder] = strong
		await db.pool.query("UPDATE users SET standing_at = 1 WHERE id = $1", [holder])
		const weak = await earnerGroups(Math.ceil(maxNew / earlyVoters), 2)
		const fresh = [...strong.slice(1), ...weak]

		await refreshStanding(db.env)

		expect(await holding(fresh)).toBe(maxNew)
		expect(await holding(strong)).toBe(strong.length)
	}, 60_000)

	it("regression: refreshes in one window grant no more than maxNew in total", async () => {
		const { maxNew, earlyVoters } = config.standing
		const fresh = await earnerGroups(Math.ceil(maxNew / earlyVoters) + 1, 2)

		await refreshStanding(db.env)
		await refreshStanding(db.env)

		expect(await holding(fresh)).toBe(maxNew)
	}, 60_000)

	it("regression: a holder confirmed only by a deferred key keeps its standing", async () => {
		await withStandingConfig({ maxNew: 1 }, async () => {
			const [ahead] = await earnerGroups(1, 3)
			const [confirmer] = await earnerGroups(1, 2)
			const holder = await user()
			await db.pool.query("UPDATE users SET standing_at = 1 WHERE id = $1", [holder])
			for (let s = 0; s < 2; s++) {
				const target = await lyric(await user())
				const crowd = []
				for (let i = 0; i < config.standing.earlyVoters - 1; i++) crowd.push(await user())
				await consensusOn(target, [holder, ...crowd], 1, T0, false)
				await vote(target, confirmer, 1, T0 + 4000)
				await recalculateScore(db.env, target)
			}

			await refreshStanding(db.env)

			expect(await hasStanding(ahead)).toBe(true)
			expect(await hasStanding(confirmer)).toBe(false)
			const { rows } = await db.pool.query("SELECT standing_at FROM users WHERE id = $1", [holder])
			expect(rows[0].standing_at).toBe(1)
		})
	}, 60_000)

	it("a downvote from a key in probation scores only after probation ends", async () => {
		await withProbationFrom(T0, async () => {
			const [key] = await earnerGroups(1, 2)
			await refreshStanding(db.env)
			expect(await hasStanding(key)).toBe(true)
			const target = await lyric(await user())
			await vote(target, key, -1, config.standing.scoredVotesFrom + 1)
			await recalculateScore(db.env, target)
			expect(await downvoteCounts(target)).toEqual({ downvotes: 0, standing_down: 0 })

			const { rows } = await db.pool.query<{ at: number }>(
				"UPDATE users SET standing_at = EXTRACT(EPOCH FROM NOW())::int - $2 - 1 WHERE id = $1 RETURNING standing_at AS at",
				[key, config.standing.probationSec]
			)
			await db.pool.query("UPDATE lyrics SET score_updated_at = $2 WHERE id = $1", [
				target,
				rows[0].at,
			])
			await prepareStanding(db.env)

			expect(await downvoteCounts(target)).toEqual({ downvotes: 1, standing_down: 1 })
		})
	})

	it("regression: only keys whose probation ended within the lookback get their votes rescored", async () => {
		await withProbationFrom(T0, async () => {
			const scoreGen = async (lyricsId: number): Promise<number> =>
				(
					await db.pool.query("SELECT score_gen::int AS score_gen FROM lyrics WHERE id = $1", [
						lyricsId,
					])
				).rows[0].score_gen
			const endedAgo = async (sec: number) => {
				const key = await seedCouncilMember(db, `council-${++seq}`)
				await db.pool.query(
					"UPDATE users SET standing_at = EXTRACT(EPOCH FROM NOW())::int - $2 WHERE id = $1",
					[key, config.standing.probationSec + sec]
				)
				const target = await lyric(await user())
				await vote(target, key, -1, config.standing.scoredVotesFrom + 1)
				return { target, before: await scoreGen(target) }
			}
			const recent = await endedAgo(60)
			const old = await endedAgo(config.standing.settledLookbackSec + 3600)

			await refreshStanding(db.env)

			expect(await scoreGen(recent.target)).toBe(recent.before + 1)
			expect(await scoreGen(old.target)).toBe(old.before)
		})
	})

	it("a holder from before probationFrom scores at once while a later grant waits", async () => {
		await withProbationFrom(T0, async () => {
			const before = await user()
			const after = await user()
			await db.pool.query("UPDATE users SET standing_at = $2 WHERE id = $1", [before, T0 - 1])
			await db.pool.query(
				"UPDATE users SET standing_at = EXTRACT(EPOCH FROM NOW())::int WHERE id = $1",
				[after]
			)
			const early = await lyric(await user())
			const late = await lyric(await user())
			await vote(early, before, -1, config.standing.scoredVotesFrom + 1)
			await vote(late, after, -1, config.standing.scoredVotesFrom + 1)
			await recalculateScore(db.env, early)
			await recalculateScore(db.env, late)

			expect(await downvoteCounts(early)).toEqual({ downvotes: 1, standing_down: 1 })
			expect(await downvoteCounts(late)).toEqual({ downvotes: 0, standing_down: 0 })
		})
	})

	it("sends one alert when a run grants alertNewPerRun new keys, then stays quiet", async () => {
		db.cache.store.clear()
		const groups = Math.ceil(config.standing.alertNewPerRun / config.standing.earlyVoters)
		await earnerGroups(groups, 2)
		const first = await standingAlerts(() => prepareStanding(db.env))
		await earnerGroups(groups, 2)
		const second = await standingAlerts(() => prepareStanding(db.env))

		expect(first).toHaveLength(1)
		expect(second).toEqual([])
	}, 60_000)

	it("regression: a failed alert send does not start the quiet period", async () => {
		db.cache.store.clear()
		const groups = Math.ceil(config.standing.alertNewPerRun / config.standing.earlyVoters)
		await earnerGroups(groups, 2)
		await standingAlerts(() => prepareStanding(db.env), 500)
		await earnerGroups(groups, 2)
		const retried = await standingAlerts(() => prepareStanding(db.env))

		expect(retried).toHaveLength(1)
	}, 60_000)

	it("regression: a paced refresh matches the open refresh while the budget is not used up", async () => {
		const [h, k, n] = [await user(), await user(), await user()]
		await db.pool.query("UPDATE users SET standing_at = 1 WHERE id = ANY($1::int[])", [[h, k]])
		const crowd = async () => [await user(), await user(), await user(), await user()]
		const confirmedBy = async (early: number, value: 1 | -1, confirmer: number) => {
			const target = await lyric(await user())
			await vote(target, early, value, T0)
			for (const [i, voter] of (await crowd()).entries()) await vote(target, voter, 1, T0 + 1 + i)
			await vote(target, confirmer, 1, T0 + 4000)
			await recalculateScore(db.env, target)
		}
		for (const key of [h, n]) {
			for (let s = 0; s < 2; s++) {
				await consensusOn(await lyric(await user()), [key, ...(await crowd()).slice(1)], 1)
			}
		}
		await confirmedBy(n, -1, h)
		await confirmedBy(k, 1, h)
		await confirmedBy(k, 1, h)
		await confirmedBy(k, -1, n)

		await refreshStanding(db.env)

		expect({
			h: await hasStanding(h),
			n: await hasStanding(n),
			k: await hasStanding(k),
		}).toEqual({ h: true, n: true, k: false })
	}, 60_000)

	it("regression: no alert when nothing was granted and the budget is zero", async () => {
		db.cache.store.clear()
		await withStandingConfig({ maxNew: 0 }, async () => {
			expect(await standingAlerts(() => prepareStanding(db.env))).toEqual([])
		})
	})
})
