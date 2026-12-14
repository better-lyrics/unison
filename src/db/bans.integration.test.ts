import { config } from "@/config"
import { liftSourceBans, listSourceBans, setBanned, setBannedMany } from "@/db/bans"
import { createBoost } from "@/db/boost"
import { getGlobalFeed } from "@/db/feed"
import {
	findByVideoId,
	findVariantsByVideoId,
	getLyricsById,
	searchByQuery,
	softDeleteLyrics,
	submitLyrics,
} from "@/db/lyrics"
import { rankingVersionKey } from "@/db/serve-cache"
import { castVote } from "@/db/votes"
import { recalculateScore, updateScores } from "@/jobs/score-updater"
import { runVoteIntegrity } from "@/jobs/vote-integrity"
import { lyricsRoutes } from "@/routes/lyrics"
import { revisionRoutes } from "@/routes/revisions"
import { voteRoutes } from "@/routes/votes"
import { saveRevision } from "@/services/lyric-revisions"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedSession,
	wipeCouncilTables,
} from "@/test/integration-harness"
import { readRevisionFixture, swapWords } from "@/test/lyric-fixtures"
import type { LyricsSubmission } from "@/types"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const BANNED_KEY = "banned-key"
const OTHER_KEY = "other-key"

function submission(over: Partial<LyricsSubmission> = {}): LyricsSubmission {
	return {
		videoId: "VID00000001",
		song: "Glue",
		artist: "Bicep",
		duration: 200,
		lyrics: "first line\nsecond line\nthird line",
		format: "plain",
		syncType: "plain",
		language: "en",
		...over,
	}
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const outcome = <T>(p: Promise<T>) =>
	p.then(
		() => "ok",
		(err) => String(err)
	)

describeIntegration("shadowban (integration)", () => {
	let db: IntegrationDb

	const seedUser = async (keyId: string): Promise<number> =>
		(
			await db.pool.query(
				"INSERT INTO users (key_id, created_at) VALUES ($1, 1700000000) RETURNING id",
				[keyId]
			)
		).rows[0].id as number

	const seedStandingUser = async (keyId: string): Promise<number> =>
		(
			await db.pool.query(
				"INSERT INTO users (key_id, created_at, standing_at) VALUES ($1, 1700000000, 1700000000) RETURNING id",
				[keyId]
			)
		).rows[0].id as number

	const submit = async (userId: number, over: Partial<LyricsSubmission> = {}) =>
		(await submitLyrics(db.env, submission(over), userId)).id

	const setScore = (lyricsId: number, effectiveScore: number) =>
		db.pool.query("UPDATE lyrics SET effective_score = $1 WHERE id = $2", [
			effectiveScore,
			lyricsId,
		])

	beforeAll(async () => {
		db = await openIntegrationDb()
	})

	afterAll(async () => {
		await db.pool.end()
	})

	beforeEach(async () => {
		db.cache.store.clear()
		await db.pool.query("DELETE FROM request_fulfillments")
		await db.pool.query("DELETE FROM votes")
		await db.pool.query("DELETE FROM reports")
		await db.pool.query("DELETE FROM lyrics_video_ids")
		await db.pool.query("DELETE FROM contribution_events")
		await db.pool.query("DELETE FROM badge_awards")
		await db.pool.query("DELETE FROM boosts")
		await db.pool.query("DELETE FROM lyrics")
		await wipeCouncilTables(db.pool)
		await db.pool.query("DELETE FROM committee_members")
		await db.pool.query("DELETE FROM users")
	})

	describe("hiding", () => {
		it("stops serving a banned submitter's lyric and falls back to another variant", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const bannedLyric = await submit(banned)
			const otherLyric = await submit(other)
			await setScore(bannedLyric, 1)

			expect((await findByVideoId(db.env, "VID00000001"))?.id).toBe(bannedLyric)
			await setBanned(db.env, BANNED_KEY, true)

			expect((await findByVideoId(db.env, "VID00000001"))?.id).toBe(otherLyric)
			expect((await findByVideoId(db.env, "VID00000001", BANNED_KEY))?.id).toBe(otherLyric)
		})

		it("drops a banned submitter's lyric from the variants list", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			await submit(banned)
			const otherLyric = await submit(other)
			await setBanned(db.env, BANNED_KEY, true)

			const variants = await findVariantsByVideoId(db.env, "VID00000001", 10)
			expect(variants.map((v) => v.id)).toEqual([otherLyric])
		})

		it("drops a banned submitter's lyric from the global feed and search", async () => {
			const banned = await seedUser(BANNED_KEY)
			const lyric = await submit(banned)
			await setScore(lyric, 1)
			await setBanned(db.env, BANNED_KEY, true)

			expect(await getGlobalFeed(db.env, 20)).toEqual([])
			expect(await searchByQuery(db.env, "Glue Bicep", 20)).toEqual([])
		})

		it("hides lyrics the banned user submits after the ban", async () => {
			await seedUser(BANNED_KEY)
			const banned = (await db.pool.query("SELECT id FROM users WHERE key_id = $1", [BANNED_KEY]))
				.rows[0].id as number
			await setBanned(db.env, BANNED_KEY, true)
			await submit(banned, { videoId: "VID00000002" })

			expect(await findByVideoId(db.env, "VID00000002")).toBeNull()
		})

		it("evicts the cached primary so the ban takes effect at once", async () => {
			const banned = await seedUser(BANNED_KEY)
			await submit(banned)
			expect(await findByVideoId(db.env, "VID00000001")).not.toBeNull()
			expect(db.cache.store.has("v:VID00000001")).toBe(true)

			await setBanned(db.env, BANNED_KEY, true)

			expect(db.cache.store.has("v:VID00000001")).toBe(false)
			expect(await findByVideoId(db.env, "VID00000001")).toBeNull()
		})

		it("evicts lyrics the banned user is credited on as an editor", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await db.pool.query(
				`INSERT INTO lyric_revisions (lyrics_id, rev_no, lyrics, format, sync_type, content_hash, author_id, status)
				 VALUES ($1, 99, 'first line', 'plain', 'plain', 'edit', $2, 'past')`,
				[lyric, banned]
			)
			expect((await findByVideoId(db.env, "VID00000001"))?.editor_ids).toEqual([banned])

			await setBanned(db.env, BANNED_KEY, true)

			expect((await findByVideoId(db.env, "VID00000001"))?.editor_ids).toBeNull()
		})
	})

	describe("direct reads", () => {
		it("regression: a banned lyric is not readable by its id", async () => {
			const banned = await seedUser(BANNED_KEY)
			const lyric = await submit(banned)
			await setBanned(db.env, BANNED_KEY, true)

			expect(await getLyricsById(db.env, lyric)).toBeNull()
		})

		it("keeps other lyrics readable by id", async () => {
			await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await setBanned(db.env, BANNED_KEY, true)

			expect((await getLyricsById(db.env, lyric))?.id).toBe(lyric)
		})
	})

	describe("votes", () => {
		it("regression: votes cast before the ban stop counting once banned", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await castVote(db.env, lyric, banned, 1)
			await recalculateScore(db.env, lyric)
			const before = await db.pool.query("SELECT vote_count FROM lyrics WHERE id = $1", [lyric])
			expect(before.rows[0].vote_count).toBe(1)

			await setBanned(db.env, BANNED_KEY, true)

			const after = await db.pool.query(
				"SELECT vote_count, effective_score FROM lyrics WHERE id = $1",
				[lyric]
			)
			expect(after.rows[0]).toEqual({ vote_count: 0, effective_score: 0 })
		})

		it("regression: a banned downvoter stops lowering the shown score", async () => {
			const banned = await seedStandingUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await castVote(db.env, lyric, banned, -1)

			await setBanned(db.env, BANNED_KEY, true)

			const row = await db.pool.query("SELECT score FROM lyrics WHERE id = $1", [lyric])
			expect(row.rows[0].score).toBe(0)
		})

		it("unban counts the old votes again", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await castVote(db.env, lyric, banned, 1)
			await setBanned(db.env, BANNED_KEY, true)
			await setBanned(db.env, BANNED_KEY, false)

			const row = await db.pool.query("SELECT vote_count FROM lyrics WHERE id = $1", [lyric])
			expect(row.rows[0].vote_count).toBe(1)
		})

		it("revokes confidence xp a third party earned through the banned votes, and unban restores it", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await castVote(db.env, lyric, banned, 1)
			await castVote(db.env, lyric, await seedUser("voter-a"), 1)
			await castVote(db.env, lyric, await seedUser("voter-b"), 1)
			await recalculateScore(db.env, lyric)
			const confidenceXp = async () =>
				(
					await db.pool.query(
						"SELECT kind FROM contribution_events WHERE user_id = $1 AND kind = 'reached-medium'",
						[other]
					)
				).rowCount
			expect(await confidenceXp()).toBe(1)

			await setBanned(db.env, BANNED_KEY, true)
			expect(await confidenceXp()).toBe(0)

			await setBanned(db.env, BANNED_KEY, false)
			expect(await confidenceXp()).toBe(1)
		})

		it("regression: revokes only the confidence xp the ban lowered", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const harsh = await seedUser("voter-harsh")
			const generous = await seedUser("voter-generous")
			const leaving = await seedUser("voter-leaving")
			await db.pool.query("UPDATE users SET avg_vote = -0.5 WHERE id = $1", [harsh])
			await db.pool.query("UPDATE users SET avg_vote = 0.5 WHERE id = ANY($1::int[])", [
				[banned, generous, leaving],
			])
			const lyric = await submit(other)
			const upvote = (voter: number) =>
				db.pool.query(
					"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1, $2, 1, 0)",
					[lyric, voter]
				)
			for (const voter of [harsh, generous, leaving]) await upvote(voter)
			await recalculateScore(db.env, lyric)
			await db.pool.query("UPDATE users SET avg_vote = 0.5 WHERE id = $1", [harsh])
			await recalculateScore(db.env, lyric)
			await db.pool.query(
				"UPDATE contribution_events SET created_at = created_at - 3600 WHERE user_id = $1",
				[other]
			)
			await upvote(banned)
			await db.pool.query("DELETE FROM votes WHERE lyrics_id = $1 AND user_id = $2", [
				lyric,
				leaving,
			])
			await recalculateScore(db.env, lyric)
			const confidence = await db.pool.query("SELECT confidence FROM lyrics WHERE id = $1", [lyric])
			expect(confidence.rows[0].confidence).toBe("medium")
			const kinds = async () =>
				(
					await db.pool.query(
						"SELECT kind FROM contribution_events WHERE user_id = $1 AND kind LIKE 'reached-%' ORDER BY kind",
						[other]
					)
				).rows.map((r) => r.kind)
			expect(await kinds()).toEqual(["reached-high", "reached-medium"])

			await setBanned(db.env, BANNED_KEY, true)

			expect(await kinds()).toEqual(["reached-high"])
		})

		const reachedMedium = async (userId: number, lyricsId: number) =>
			(
				await db.pool.query(
					"SELECT 1 FROM contribution_events WHERE user_id = $1 AND ref_id = $2 AND kind = 'reached-medium'",
					[userId, lyricsId]
				)
			).rowCount
		const unsettled = async () =>
			(await db.pool.query("SELECT lyrics_id FROM ban_settlements WHERE settled_at IS NULL")).rows

		it("regression: banning a submitter while their lyric is deleted does not deadlock", async () => {
			const submitter = await seedUser(BANNED_KEY)
			const admin = await seedUser("admin-key")
			const lyric = await submit(submitter)
			await castVote(db.env, lyric, submitter, 1)
			const gate = await db.pool.connect()
			let ban: Promise<string>
			let removal: Promise<string>
			try {
				await gate.query("BEGIN")
				await gate.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
					`lyric-revisions:author:${submitter}`,
				])
				ban = outcome(setBannedMany(db.env, [BANNED_KEY], true))
				await pause(300)
				removal = outcome(softDeleteLyrics(db.env, lyric, admin, "admin", "duplicate upload"))
				await pause(300)
				await gate.query("COMMIT")
			} finally {
				gate.release()
			}

			expect({ ban: await ban, removal: await removal }).toEqual({ ban: "ok", removal: "ok" })
		})

		it("a settlement that fails during the ban is finished by the next score job", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await castVote(db.env, lyric, banned, 1)
			await castVote(db.env, lyric, await seedUser("voter-a"), 1)
			await castVote(db.env, lyric, await seedUser("voter-b"), 1)
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION ban_recalc_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.id = ${lyric} AND NEW.score_done_gen <> OLD.score_done_gen THEN RAISE EXCEPTION 'blocked'; END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				"CREATE TRIGGER ban_recalc_fail BEFORE UPDATE ON lyrics FOR EACH ROW EXECUTE FUNCTION ban_recalc_fail()"
			)
			try {
				expect(await setBanned(db.env, BANNED_KEY, true)).toBe(true)
			} finally {
				await db.pool.query("DROP TRIGGER IF EXISTS ban_recalc_fail ON lyrics")
				await db.pool.query("DROP FUNCTION IF EXISTS ban_recalc_fail()")
			}
			expect(await unsettled()).toEqual([{ lyrics_id: lyric }])

			await updateScores(db.env)

			expect(await unsettled()).toEqual([])
			expect(await reachedMedium(other, lyric)).toBe(0)
		})

		it("regression: banning a council member while they seal a lyric does not deadlock", async () => {
			const member = await seedUser(BANNED_KEY)
			await db.pool.query("INSERT INTO committee_members (user_id) VALUES ($1)", [member])
			const lyric = await submit(await seedUser(OTHER_KEY))
			await castVote(db.env, lyric, member, 1)
			const gate = await db.pool.connect()
			let ban: Promise<string>
			let seal: Promise<string>
			try {
				await gate.query("BEGIN")
				await gate.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
					`lyric-revisions:author:${member}`,
				])
				ban = outcome(setBanned(db.env, BANNED_KEY, true))
				await pause(300)
				seal = outcome(createBoost(db.env, member, lyric, "web"))
				await pause(300)
				await gate.query("COMMIT")
			} finally {
				gate.release()
			}

			expect({ ban: await ban, seal: await seal }).toEqual({ ban: "ok", seal: "ok" })
		})

		it("regression: banning keys that are still voting does not deadlock", async () => {
			const x = await seedUser(BANNED_KEY)
			const z = await seedUser("banned-key-z")
			const lyric = await submit(await seedUser(OTHER_KEY))
			await castVote(db.env, lyric, z, -1)
			const gate = await db.pool.connect()
			let ban: Promise<string>
			let vote: Promise<string>
			try {
				await gate.query("BEGIN")
				await gate.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
					`lyric-revisions:author:${x}`,
				])
				ban = outcome(setBannedMany(db.env, [BANNED_KEY, "banned-key-z"], true))
				await pause(300)
				vote = outcome(castVote(db.env, lyric, x, -1))
				await pause(300)
				await gate.query("COMMIT")
			} finally {
				gate.release()
			}

			expect({ ban: await ban, vote: await vote }).toEqual({ ban: "ok", vote: "ok" })
		})

		it("regression: a ban that fails in a later chunk settles what committed, and the job settles the rest", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const stuck = await submit(other)
			const settledNow = await submit(other, { videoId: "VID00000002" })
			for (const lyric of [stuck, settledNow]) {
				await castVote(db.env, lyric, banned, 1)
				await castVote(db.env, lyric, await seedUser(`voter-a-${lyric}`), 1)
				await castVote(db.env, lyric, await seedUser(`voter-b-${lyric}`), 1)
				expect(await reachedMedium(other, lyric)).toBe(1)
			}
			await db.pool.query(
				"INSERT INTO users (key_id) SELECT 'filler-' || g FROM generate_series(1, 499) g"
			)
			await seedUser("fail-key")
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION ban_chunk_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.key_id = 'fail-key' THEN RAISE EXCEPTION 'blocked'; END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION ban_recalc_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.id = ${stuck} AND NEW.score_done_gen <> OLD.score_done_gen THEN RAISE EXCEPTION 'recalc blocked'; END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				"CREATE TRIGGER ban_chunk_fail BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION ban_chunk_fail()"
			)
			await db.pool.query(
				"CREATE TRIGGER ban_recalc_fail BEFORE UPDATE ON lyrics FOR EACH ROW EXECUTE FUNCTION ban_recalc_fail()"
			)
			const keys = [
				BANNED_KEY,
				...Array.from({ length: 499 }, (_, i) => `filler-${i + 1}`),
				"fail-key",
			]
			try {
				await expect(setBannedMany(db.env, keys, true)).rejects.toThrow("blocked")
			} finally {
				await db.pool.query("DROP TRIGGER IF EXISTS ban_chunk_fail ON users")
				await db.pool.query("DROP TRIGGER IF EXISTS ban_recalc_fail ON lyrics")
				await db.pool.query("DROP FUNCTION IF EXISTS ban_chunk_fail()")
				await db.pool.query("DROP FUNCTION IF EXISTS ban_recalc_fail()")
			}
			expect(await unsettled()).toEqual([{ lyrics_id: stuck }])
			expect(await reachedMedium(other, settledNow)).toBe(0)

			await runVoteIntegrity(db.env)

			expect(await unsettled()).toEqual([])
			const row = await db.pool.query("SELECT confidence FROM lyrics WHERE id = $1", [stuck])
			expect(row.rows[0].confidence).toBe("low")
			expect(await reachedMedium(other, stuck)).toBe(0)
		})

		it("regression: revokes confidence xp a recalc earned from a banned vote while the ban ran", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			for (const voter of [banned, await seedUser("voter-a"), await seedUser("voter-b")]) {
				await db.pool.query(
					"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1, $2, 1, 0)",
					[lyric, voter]
				)
			}
			const gen = (
				await db.pool.query("SELECT score_gen::text AS gen FROM lyrics WHERE id = $1", [lyric])
			).rows[0].gen as string
			const holder = await db.pool.connect()
			let ban: Promise<boolean>
			let staleRecalc: Promise<boolean>
			try {
				await holder.query("BEGIN")
				await holder.query("SELECT id FROM lyrics WHERE id = $1 FOR UPDATE", [lyric])
				ban = setBanned(db.env, BANNED_KEY, true)
				await pause(200)
				staleRecalc = recalculateScore(db.env, lyric, { marked: gen })
				await pause(200)
				await holder.query("COMMIT")
			} finally {
				holder.release()
			}
			await Promise.all([ban, staleRecalc])

			const row = await db.pool.query("SELECT confidence FROM lyrics WHERE id = $1", [lyric])
			expect(row.rows[0].confidence).toBe("low")
			expect(await reachedMedium(other, lyric)).toBe(0)
		})

		it("unban leaves no settlement behind that could revoke xp later", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await castVote(db.env, lyric, banned, 1)
			await castVote(db.env, lyric, await seedUser("voter-a"), 1)
			await castVote(db.env, lyric, await seedUser("voter-b"), 1)
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION ban_recalc_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.id = ${lyric} AND NEW.score_done_gen <> OLD.score_done_gen THEN RAISE EXCEPTION 'blocked'; END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				"CREATE TRIGGER ban_recalc_fail BEFORE UPDATE ON lyrics FOR EACH ROW EXECUTE FUNCTION ban_recalc_fail()"
			)
			try {
				await setBanned(db.env, BANNED_KEY, true)
			} finally {
				await db.pool.query("DROP TRIGGER IF EXISTS ban_recalc_fail ON lyrics")
				await db.pool.query("DROP FUNCTION IF EXISTS ban_recalc_fail()")
			}
			expect(await unsettled()).toEqual([{ lyrics_id: lyric }])

			await setBanned(db.env, BANNED_KEY, false)
			expect(await unsettled()).toEqual([])
			for (const key of ["voter-c", "voter-d", "voter-e", "voter-f"]) {
				await castVote(db.env, lyric, await seedStandingUser(key), -1)
			}
			await runVoteIntegrity(db.env)

			expect(await reachedMedium(other, lyric)).toBe(1)
		})

		it("regression: one failed recalculation does not stop the rest of a ban", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const failing = await submit(other)
			const healthy = await submit(other, { videoId: "VID00000002" })
			await castVote(db.env, failing, banned, 1)
			await castVote(db.env, healthy, banned, 1)
			db.cache.store.set("v:VID00000002", "{}")
			await db.pool.query(
				`CREATE OR REPLACE FUNCTION ban_recalc_fail() RETURNS trigger AS $$
				BEGIN
					IF NEW.id = ${failing} AND NEW.score_done_gen <> OLD.score_done_gen THEN RAISE EXCEPTION 'blocked'; END IF;
					RETURN NEW;
				END $$ LANGUAGE plpgsql`
			)
			await db.pool.query(
				"CREATE TRIGGER ban_recalc_fail BEFORE UPDATE ON lyrics FOR EACH ROW EXECUTE FUNCTION ban_recalc_fail()"
			)
			try {
				expect(await setBanned(db.env, BANNED_KEY, true)).toBe(true)
			} finally {
				await db.pool.query("DROP TRIGGER IF EXISTS ban_recalc_fail ON lyrics")
				await db.pool.query("DROP FUNCTION IF EXISTS ban_recalc_fail()")
			}

			const rows = await db.pool.query(
				"SELECT id, vote_count, score_gen <> score_done_gen AS stale FROM lyrics WHERE id = ANY($1::int[]) ORDER BY id",
				[[failing, healthy]]
			)
			expect(rows.rows).toEqual([
				{ id: failing, vote_count: 1, stale: true },
				{ id: healthy, vote_count: 0, stale: false },
			])
			expect(db.cache.store.has("v:VID00000002")).toBe(false)
		})

		it("regression: revokes confidence xp a pass that counted the banned vote commits after the ban", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			for (const key of ["voter-a", "voter-b"]) {
				await db.pool.query(
					"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1, $2, 1, 0)",
					[lyric, await seedUser(key)]
				)
			}
			await recalculateScore(db.env, lyric)
			await db.pool.query(
				"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1, $2, 1, 0)",
				[lyric, banned]
			)
			const gen = (
				await db.pool.query(
					"UPDATE lyrics SET score_gen = score_gen + 1 WHERE id = $1 RETURNING score_gen::text AS gen",
					[lyric]
				)
			).rows[0].gen as string
			const blocker = await db.pool.connect()
			let pass: Promise<boolean>
			let ban: Promise<boolean>
			try {
				await blocker.query("BEGIN")
				await blocker.query(
					"INSERT INTO contribution_events (user_id, delta, kind, ref_type, ref_id) VALUES ($1, 1, 'first-for-song', 'lyric', $2)",
					[other, lyric]
				)
				pass = recalculateScore(db.env, lyric, { marked: gen })
				await pause(300)
				await db.pool.query(
					"INSERT INTO contribution_events (user_id, delta, kind, ref_type, ref_id) VALUES ($1, 1, 'request-filled', 'fulfillment', 1)",
					[await seedUser("unrelated")]
				)
				ban = setBanned(db.env, BANNED_KEY, true)
				await pause(300)
				await blocker.query("ROLLBACK")
			} finally {
				blocker.release()
			}
			await Promise.all([pass, ban])

			const row = await db.pool.query("SELECT confidence FROM lyrics WHERE id = $1", [lyric])
			expect(row.rows[0].confidence).toBe("low")
			expect(await reachedMedium(other, lyric)).toBe(0)
		})

		it("regression: a banned downvote cast before the xp does not cost the submitter that xp", async () => {
			const banned = await seedStandingUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await castVote(db.env, lyric, banned, -1)
			for (const key of ["voter-a", "voter-b", "voter-c"]) {
				await castVote(db.env, lyric, await seedUser(key), 1)
			}
			expect(await reachedMedium(other, lyric)).toBe(1)
			for (const key of ["voter-d", "voter-e", "voter-f"]) {
				await castVote(db.env, lyric, await seedStandingUser(key), -1)
			}

			await setBanned(db.env, BANNED_KEY, true)

			const row = await db.pool.query("SELECT confidence FROM lyrics WHERE id = $1", [lyric])
			expect(row.rows[0].confidence).toBe("low")
			expect(await reachedMedium(other, lyric)).toBe(1)
		})

		it("regression: unbanning a key whose vote predates the xp keeps the xp", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await castVote(db.env, lyric, banned, 1)
			await setBanned(db.env, BANNED_KEY, true)
			for (const key of ["voter-a", "voter-b", "voter-c"]) {
				await castVote(db.env, lyric, await seedUser(key), 1)
			}
			expect(await reachedMedium(other, lyric)).toBe(1)
			for (const key of ["voter-d", "voter-e", "voter-f"]) {
				await castVote(db.env, lyric, await seedStandingUser(key), -1)
			}

			await setBanned(db.env, BANNED_KEY, false)

			expect(await reachedMedium(other, lyric)).toBe(1)
		})

		it("regression: keeps confidence xp on a lyric that was already low before the ban", async () => {
			const banned = await seedStandingUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			for (const key of ["voter-a", "voter-b", "voter-c"]) {
				await castVote(db.env, lyric, await seedUser(key), 1)
			}
			for (const key of ["voter-d", "voter-e", "voter-f"]) {
				await castVote(db.env, lyric, await seedStandingUser(key), -1)
			}
			await db.pool.query(
				"UPDATE contribution_events SET created_at = created_at - 3600 WHERE user_id = $1",
				[other]
			)
			await castVote(db.env, lyric, banned, -1)
			const confidence = await db.pool.query("SELECT confidence FROM lyrics WHERE id = $1", [lyric])
			expect(confidence.rows[0].confidence).toBe("low")
			const confidenceXp = async () =>
				(
					await db.pool.query(
						"SELECT 1 FROM contribution_events WHERE user_id = $1 AND kind = 'reached-medium'",
						[other]
					)
				).rowCount
			expect(await confidenceXp()).toBe(1)

			await setBanned(db.env, BANNED_KEY, true)

			expect(await confidenceXp()).toBe(1)
		})

		it("records a banned user's vote without counting it", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const lyric = await submit(other)
			await setBanned(db.env, BANNED_KEY, true)

			const result = await castVote(db.env, lyric, banned, 1)

			expect(result.success).toBe(true)
			const votes = await db.pool.query("SELECT 1 FROM votes WHERE lyrics_id = $1", [lyric])
			expect(votes.rowCount).toBe(1)
			const row = await db.pool.query("SELECT vote_count FROM lyrics WHERE id = $1", [lyric])
			expect(row.rows[0].vote_count).toBe(0)
		})

		it("still records votes from users who are not banned", async () => {
			await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			const voter = await seedUser("voter-key")
			const lyric = await submit(other)
			await setBanned(db.env, BANNED_KEY, true)

			await castVote(db.env, lyric, voter, 1)

			const votes = await db.pool.query("SELECT 1 FROM votes WHERE lyrics_id = $1", [lyric])
			expect(votes.rowCount).toBe(1)
		})
	})

	describe("invariants", () => {
		it("never deletes, penalises or rescores anything", async () => {
			const banned = await seedUser(BANNED_KEY)
			const lyric = await submit(banned)
			await setBanned(db.env, BANNED_KEY, true)

			const row = await db.pool.query(
				"SELECT deleted_at, reputation_penalized FROM lyrics WHERE id = $1",
				[lyric]
			)
			expect(row.rows[0]).toEqual({ deleted_at: null, reputation_penalized: false })
			const user = await db.pool.query("SELECT reputation FROM users WHERE id = $1", [banned])
			expect(user.rows[0].reputation).toBe(1)
		})

		it("the score job does not treat a ban as an auto-hide penalty", async () => {
			const banned = await seedUser(BANNED_KEY)
			const lyric = await submit(banned)
			await setBanned(db.env, BANNED_KEY, true)

			await updateScores(db.env)

			const row = await db.pool.query("SELECT reputation_penalized FROM lyrics WHERE id = $1", [
				lyric,
			])
			expect(row.rows[0].reputation_penalized).toBe(false)
		})

		it("unban restores every lyric exactly as before", async () => {
			const banned = await seedUser(BANNED_KEY)
			const lyric = await submit(banned)
			await setBanned(db.env, BANNED_KEY, true)
			await setBanned(db.env, BANNED_KEY, false)

			expect((await findByVideoId(db.env, "VID00000001"))?.id).toBe(lyric)
		})

		it("keeps the first ban time when banned twice", async () => {
			await seedUser(BANNED_KEY)
			await setBanned(db.env, BANNED_KEY, true)
			const first = (
				await db.pool.query("SELECT banned_at FROM users WHERE key_id = $1", [BANNED_KEY])
			).rows[0].banned_at
			await db.pool.query("UPDATE users SET banned_at = banned_at - 100 WHERE key_id = $1", [
				BANNED_KEY,
			])
			await setBanned(db.env, BANNED_KEY, true)

			const after = (
				await db.pool.query("SELECT banned_at FROM users WHERE key_id = $1", [BANNED_KEY])
			).rows[0].banned_at
			expect(after).toBe(first - 100)
		})
	})

	describe("edge cases", () => {
		it("returns false for an unknown key", async () => {
			expect(await setBanned(db.env, "nobody", true)).toBe(false)
		})

		it("regression: lyrics with no submitter stay visible while someone is banned", async () => {
			await seedUser(BANNED_KEY)
			await setBanned(db.env, BANNED_KEY, true)
			const anon = await db.pool.query(
				`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics, format, sync_type, submitter_id)
				 VALUES ('VID00000003', 'Song', 'Artist', 180, 'song', 'artist', 'plain text', 'plain', 'plain', NULL) RETURNING id`
			)

			expect((await findByVideoId(db.env, "VID00000003"))?.id).toBe(anon.rows[0].id)
		})

		it("regression: a ban tells the Better Lyrics API about every touched video in one call", async () => {
			const banned = await seedUser(BANNED_KEY)
			const other = await seedUser(OTHER_KEY)
			await submit(banned, { videoId: "VID00000009" })
			const voted = ["VID00000010", "VID00000011", "VID00000012"]
			for (const videoId of voted)
				await castVote(db.env, await submit(other, { videoId }), banned, -1)
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null))
			db.env.BLYRICS_API_INVALIDATE = { url: "https://blyrics.invalid/invalidate", secret: "s" }
			let calls: Parameters<typeof fetch>[] = []
			try {
				await setBanned(db.env, BANNED_KEY, true)
				calls = [...fetchSpy.mock.calls]
			} finally {
				db.env.BLYRICS_API_INVALIDATE = null
				fetchSpy.mockRestore()
			}

			expect(calls).toHaveLength(1)
			const body = JSON.parse(String(calls[0][1]?.body)) as {
				videoIds: string[]
				versions: Record<string, number>
			}
			expect(body.videoIds.sort()).toEqual(["VID00000009", ...voted])
			// Each video carries the version its removal bumped, so a late refresh push cannot undo it.
			for (const videoId of body.videoIds) {
				expect(body.versions[videoId]).toBe(
					Number(await db.env.CACHE.get(rankingVersionKey(videoId)))
				)
			}
		})
	})

	describe("write requests", () => {
		const EDGE_SECRET = "integration-edge-secret"
		const LRC = readRevisionFixture("amazing-grace.lrc")
		const CREATED_AT = Math.floor(Date.now() / 1000) - 3600

		const seedFreshKey = async (keyId: string, token: string): Promise<number> => {
			seedSession(db, token, keyId)
			return (
				await db.pool.query("INSERT INTO users (key_id, created_at) VALUES ($1, $2) RETURNING id", [
					keyId,
					CREATED_AT,
				])
			).rows[0].id as number
		}

		const send = async (
			route: "votes" | "lyrics" | "revisions",
			method: string,
			path: string,
			token: string,
			body?: unknown,
			headers: Record<string, string> = {}
		) => {
			const app = { votes: voteRoutes, lyrics: lyricsRoutes, revisions: revisionRoutes }[route](
				db.env
			)
			const res = await app.handle(
				new Request(`http://localhost${path}`, {
					method,
					headers: {
						authorization: `Bearer ${token}`,
						...(body === undefined ? {} : { "content-type": "application/json" }),
						...headers,
					},
					body: body === undefined ? undefined : JSON.stringify(body),
				})
			)
			return { status: res.status, body: await res.json() }
		}

		const sameShape = (value: unknown, own: Set<unknown>): unknown => {
			if (Array.isArray(value)) return value.map((v) => sameShape(v, own))
			if (value && typeof value === "object") {
				return Object.fromEntries(
					Object.entries(value).map(([k, v]) => [
						k,
						(typeof v === "string" && own.has(v)) || /(^id$|Id$|At$|^displayName$)/.test(k)
							? typeof v
							: sameShape(v, own),
					])
				)
			}
			return value
		}

		it("ignores the edge flag without the matching edge secret", async () => {
			db.env.EDGE_SHARED_SECRET = EDGE_SECRET
			try {
				await seedFreshKey(BANNED_KEY, "token-a")
				const lyric = await submit(await seedUser(OTHER_KEY))
				await send(
					"votes",
					"POST",
					`/lyrics/${lyric}/vote`,
					"token-a",
					{ vote: 1 },
					{
						"x-edge-secret": "integration-edge-secreX",
						"x-edge-verdict": "1",
					}
				)
			} finally {
				db.env.EDGE_SHARED_SECRET = null
			}

			const row = await db.pool.query("SELECT banned_at FROM users WHERE key_id = $1", [BANNED_KEY])
			expect(row.rows[0].banned_at).toBeNull()
		})

		it("acts on a flagged write, and the council lifts that day's group", async () => {
			db.env.EDGE_SHARED_SECRET = EDGE_SECRET
			const edge = { "x-edge-secret": EDGE_SECRET, "x-edge-verdict": "1" }
			let vote: Awaited<ReturnType<typeof send>>
			try {
				await seedFreshKey(BANNED_KEY, "token-a")
				const lyric = await submit(await seedUser(OTHER_KEY))
				vote = await send("votes", "POST", `/lyrics/${lyric}/vote`, "token-a", { vote: -1 }, edge)
			} finally {
				db.env.EDGE_SHARED_SECRET = null
			}

			expect(vote.status).toBe(200)
			const row = await db.pool.query("SELECT banned_at, ban_source FROM users WHERE key_id = $1", [
				BANNED_KEY,
			])
			expect(row.rows[0].banned_at).not.toBeNull()
			expect(row.rows[0].ban_source).toBe("edge")
			const groups = await listSourceBans(db.env, "edge")
			expect(groups.map((g) => g.keys)).toEqual([1])

			expect(await liftSourceBans(db.env, "edge", groups[0].day)).toBe(1)
			const lifted = await db.pool.query(
				"SELECT banned_at, ban_source FROM users WHERE key_id = $1",
				[BANNED_KEY]
			)
			expect(lifted.rows[0]).toEqual({ banned_at: null, ban_source: null })
		})

		it("refuses an auto action on an exempt, older or cleared key even when called directly", async () => {
			const member = await seedFreshKey("member-key", "token-m")
			await db.pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')", [
				member,
			])
			const older = await seedFreshKey("older-key", "token-o")
			await db.pool.query("UPDATE users SET created_at = $2 WHERE id = $1", [
				older,
				CREATED_AT - config.freshKey.holdSec,
			])
			const cleared = await seedFreshKey("cleared-key", "token-c")
			await db.pool.query("UPDATE users SET auto_action_cleared_at = $2 WHERE id = $1", [
				cleared,
				CREATED_AT,
			])

			const standing = await seedFreshKey("standing-key", "token-s")
			await db.pool.query("UPDATE users SET standing_at = 1 WHERE id = $1", [standing])

			for (const keyId of ["member-key", "older-key", "cleared-key", "standing-key"]) {
				expect(await setBanned(db.env, keyId, true, { source: "edge" })).toBe(false)
			}
			const { rows } = await db.pool.query(
				"SELECT COUNT(*)::int AS n FROM users WHERE banned_at IS NOT NULL"
			)
			expect(rows[0].n).toBe(0)
		})

		it("keeps a lyric from a banned key out of reach of council votes", async () => {
			const member = await seedFreshKey("member-key", "token-m")
			await db.pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')", [
				member,
			])
			const lyric = await submit(await seedUser(OTHER_KEY))
			await setBanned(db.env, OTHER_KEY, true)

			const vote = await send("votes", "POST", `/lyrics/${lyric}/vote`, "token-m", { vote: 1 })
			expect(vote.status).toBe(404)
		})

		it("never acts again on a key an admin unbanned", async () => {
			db.env.EDGE_SHARED_SECRET = EDGE_SECRET
			const edge = { "x-edge-secret": EDGE_SECRET, "x-edge-verdict": "1" }
			try {
				await seedFreshKey(BANNED_KEY, "token-a")
				const lyric = await submit(await seedUser(OTHER_KEY))
				await send("votes", "POST", `/lyrics/${lyric}/vote`, "token-a", { vote: -1 }, edge)
				await setBanned(db.env, BANNED_KEY, true)
				await setBanned(db.env, BANNED_KEY, false)
				await send("votes", "POST", `/lyrics/${lyric}/vote`, "token-a", { vote: 1 }, edge)
			} finally {
				db.env.EDGE_SHARED_SECRET = null
			}

			const row = await db.pool.query("SELECT banned_at FROM users WHERE key_id = $1", [BANNED_KEY])
			expect(row.rows[0].banned_at).toBeNull()
		})

		it("never acts again on a key the council lifted", async () => {
			db.env.EDGE_SHARED_SECRET = EDGE_SECRET
			const edge = { "x-edge-secret": EDGE_SECRET, "x-edge-verdict": "1" }
			try {
				await seedFreshKey(BANNED_KEY, "token-a")
				const lyric = await submit(await seedUser(OTHER_KEY))
				await send("votes", "POST", `/lyrics/${lyric}/vote`, "token-a", { vote: -1 }, edge)
				const [group] = await listSourceBans(db.env, "edge")
				expect(await liftSourceBans(db.env, "edge", group.day)).toBe(1)
				await send("votes", "POST", `/lyrics/${lyric}/vote`, "token-a", { vote: 1 }, edge)
			} finally {
				db.env.EDGE_SHARED_SECRET = null
			}

			const row = await db.pool.query("SELECT banned_at FROM users WHERE key_id = $1", [BANNED_KEY])
			expect(row.rows[0].banned_at).toBeNull()
		})

		it("never acts on a council member", async () => {
			db.env.EDGE_SHARED_SECRET = EDGE_SECRET
			try {
				const member = await seedFreshKey(BANNED_KEY, "token-a")
				await db.pool.query(
					"INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')",
					[member]
				)
				const lyric = await submit(await seedUser(OTHER_KEY))
				await send(
					"votes",
					"POST",
					`/lyrics/${lyric}/vote`,
					"token-a",
					{ vote: 1 },
					{
						"x-edge-secret": EDGE_SECRET,
						"x-edge-verdict": "1",
					}
				)
			} finally {
				db.env.EDGE_SHARED_SECRET = null
			}

			const row = await db.pool.query("SELECT banned_at FROM users WHERE key_id = $1", [BANNED_KEY])
			expect(row.rows[0].banned_at).toBeNull()
		})

		it("never acts on a key older than the new-key window", async () => {
			db.env.EDGE_SHARED_SECRET = EDGE_SECRET
			try {
				const userId = await seedFreshKey(BANNED_KEY, "token-a")
				await db.pool.query("UPDATE users SET created_at = $2 WHERE id = $1", [
					userId,
					Math.floor(Date.now() / 1000) - config.freshKey.holdSec - 60,
				])
				const lyric = await submit(await seedUser(OTHER_KEY))
				await send(
					"votes",
					"POST",
					`/lyrics/${lyric}/vote`,
					"token-a",
					{ vote: 1 },
					{
						"x-edge-secret": EDGE_SECRET,
						"x-edge-verdict": "1",
					}
				)
			} finally {
				db.env.EDGE_SHARED_SECRET = null
			}

			const row = await db.pool.query("SELECT banned_at FROM users WHERE key_id = $1", [BANNED_KEY])
			expect(row.rows[0].banned_at).toBeNull()
		})

		it("returns the standard vote and suggestion responses", async () => {
			const owner = await seedUser("owner-key")
			const responses: Record<string, unknown[]> = {}
			for (const [keyId, token, video, votedVideo, suggestedVideo, ownVideo] of [
				[OTHER_KEY, "token-n", "VID00000020", "VID00000030", "VID00000040", "VID00000050"],
				[BANNED_KEY, "token-b", "VID00000021", "VID00000031", "VID00000041", "VID00000051"],
			] as const) {
				const userId = await seedFreshKey(keyId, token)
				await db.pool.query("UPDATE users SET created_at = $2 WHERE id = $1", [
					userId,
					CREATED_AT - config.freshKey.holdSec,
				])
				const standing = await submit(userId, { videoId: ownVideo })
				if (keyId === BANNED_KEY) expect(await setBanned(db.env, BANNED_KEY, true)).toBe(true)
				const voted = await submit(owner, { videoId: votedVideo })
				const suggested = await submit(owner, {
					videoId: suggestedVideo,
					lyrics: LRC,
					format: "lrc",
					syncType: "linesync",
				})
				const own = new Set<unknown>([keyId, userId, standing, voted, suggested])
				const steps = [
					await send("votes", "POST", `/lyrics/${voted}/vote`, token, { vote: -1 }),
					await send("votes", "POST", `/lyrics/${voted}/vote`, token, { vote: -1 }),
					await send("votes", "POST", `/lyrics/${voted}/vote`, token, { vote: 1 }),
					await send("votes", "DELETE", `/lyrics/${voted}/vote`, token),
					await send("votes", "DELETE", `/lyrics/${voted}/vote`, token),
					await send("votes", "POST", `/lyrics/${voted}/report`, token, { reason: "wrong_song" }),
					await send("votes", "POST", `/lyrics/${voted}/report`, token, { reason: "wrong_song" }),
					await send("lyrics", "POST", "/lyrics/submit", token, {
						videoId: video,
						song: "Glue",
						artist: "Bicep",
						duration: 200,
						lyrics: "first line\nsecond line",
						format: "plain",
					}),
					await send("revisions", "POST", `/lyrics/${suggested}/revisions`, token, {
						lyrics: swapWords(LRC, 1),
						format: "lrc",
						language: "en",
					}),
				]
				const mine = (steps[7].body as { data: { id: number } }).data.id
				const saved = (steps[8].body as { data: { revision: { id: number } } }).data.revision.id
				steps.push(
					await send("votes", "POST", `/lyrics/${mine}/vote`, token, { vote: 1 }),
					await send("votes", "POST", `/lyrics/${mine}/report`, token, { reason: "wrong_song" }),
					await send("revisions", "GET", `/lyrics/${suggested}/revisions/${saved}`, token),
					await send("revisions", "GET", `/lyrics/${suggested}/revisions/${saved}/diff`, token),
					await send("lyrics", "GET", `/lyrics/${suggested}`, token)
				)
				const superseded = await saveRevision(db.env, suggested, owner, {
					lyrics: swapWords(LRC, 2),
					format: "lrc",
					language: "en",
				})
				expect(superseded.ok).toBe(true)
				steps.push(
					await send("revisions", "GET", `/lyrics/${suggested}/revisions`, token),
					await send("revisions", "GET", `/lyrics/${suggested}/revisions/${saved}`, token),
					await send("lyrics", "GET", `/lyrics/${suggested}`, token)
				)
				responses[keyId] = steps.map((step) => sameShape(step, own))
			}

			expect(responses[BANNED_KEY]).toEqual(responses[OTHER_KEY])
			expect(responses[OTHER_KEY]).toContainEqual(
				expect.objectContaining({ status: 200, body: expect.objectContaining({ success: true }) })
			)
		})
	})
})
