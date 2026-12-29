import { readFileSync } from "node:fs"
import { config } from "@/config"
import { awardConsensusVotes, getXp } from "@/db/contribution-events"
import { castVote, removeVote } from "@/db/votes"
import { D1Compat, LOCK_NAMESPACE } from "@/infra/database"
import { resyncVoteCounts } from "@/jobs/resync-vote-counts"
import { prepareStanding, recalculateScore, updateScores } from "@/jobs/score-updater"
import { seedVerdictConfirmer, wipeCouncilTables } from "@/test/integration-harness"
import type { Env } from "@/types"
import pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

const { Pool } = pg

const shouldRun = process.env.RUN_INTEGRATION === "1"
const describeIntegration = shouldRun ? describe : describe.skip

describeIntegration("score-updater xp emission (integration)", () => {
	const url = process.env.INTEGRATION_DATABASE_URL ?? process.env.DATABASE_URL
	let pool: pg.Pool
	let env: Env
	let keyCounter = 0

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
		(await pool.query(sql, params)).rows[0] as T
	const num = async (sql: string, params: unknown[] = []): Promise<number> =>
		Number((await pool.query(sql, params)).rows[0].n)

	async function insertUser(reputation = 1.0, avgVote = 0): Promise<number> {
		keyCounter++
		const row = await one<{ id: number }>(
			"INSERT INTO users (key_id, reputation, avg_vote, created_at) VALUES ($1, $2, $3, 1700000000) RETURNING id",
			[`key-${keyCounter}`, reputation, avgVote]
		)
		return row.id
	}

	async function insertLyric(submitterId: number | null, videoId: string): Promise<number> {
		const row = await one<{ id: number }>(
			`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics, format, sync_type, submitter_id)
			 VALUES ($1, 'Song', 'Artist', 180, 'song', 'artist', 'gz', 'lrc', 'linesync', $2) RETURNING id`,
			[videoId, submitterId]
		)
		return row.id
	}

	async function upvote(lyricsId: number, reputation: number, avgVote: number): Promise<void> {
		const voterId = await insertUser(reputation, avgVote)
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,1,0)",
			[lyricsId, voterId]
		)
	}

	async function downvote(lyricsId: number, reputation: number, avgVote: number): Promise<void> {
		const voterId = await insertUser(reputation, avgVote)
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,-1,0)",
			[lyricsId, voterId]
		)
	}

	const countEvents = (submitterId: number, kind: string): Promise<number> =>
		num("SELECT count(*)::int n FROM contribution_events WHERE user_id = $1 AND kind = $2", [
			submitterId,
			kind,
		])

	const eventDelta = (submitterId: number, kind: string): Promise<number> =>
		num("SELECT delta::int n FROM contribution_events WHERE user_id = $1 AND kind = $2", [
			submitterId,
			kind,
		])

	const confidenceOf = async (lyricsId: number): Promise<string> =>
		(await one<{ confidence: string }>("SELECT confidence FROM lyrics WHERE id = $1", [lyricsId]))
			.confidence

	beforeAll(async () => {
		if (!url) throw new Error("INTEGRATION_DATABASE_URL or DATABASE_URL is required")
		pool = new Pool({ connectionString: url })
		const schema = readFileSync(new URL("../../schema.sql", import.meta.url), "utf-8")
		await pool.query(schema)
		env = { DB: new D1Compat(pool), CACHE: { delete: async () => {} } } as unknown as Env
	})

	afterAll(async () => {
		await pool.end()
	})

	async function wipe() {
		await pool.query("DELETE FROM boosts")
		await pool.query("DELETE FROM badge_awards")
		await pool.query("DELETE FROM committee_members")
		await pool.query("DELETE FROM contribution_events")
		await pool.query("DELETE FROM votes")
		await pool.query("DELETE FROM reports")
		await pool.query("DELETE FROM lyrics")
		await wipeCouncilTables(pool)
		await pool.query(
			"UPDATE users SET vote_strike_id = NULL, ban_cohort_id = NULL WHERE vote_strike_id IS NOT NULL OR ban_cohort_id IS NOT NULL"
		)
		await pool.query("DELETE FROM vote_strike_holds")
		await pool.query("DELETE FROM vote_strikes")
		await pool.query("DELETE FROM users")
		await pool.query("DELETE FROM public_keys")
	}

	beforeEach(wipe)

	it("awards reached-medium exactly once when a lyric reaches medium confidence", async () => {
		const submitter = await insertUser()
		const lyricId = await insertLyric(submitter, "vidMedium")
		await upvote(lyricId, 1.0, 0)
		await upvote(lyricId, 1.0, 0)
		await upvote(lyricId, 1.0, 0)

		await recalculateScore(env, lyricId)

		expect(await confidenceOf(lyricId)).toBe("medium")
		expect(await countEvents(submitter, "reached-medium")).toBe(1)
		expect(await eventDelta(submitter, "reached-medium")).toBe(20)
		expect(await countEvents(submitter, "reached-high")).toBe(0)

		await recalculateScore(env, lyricId)

		expect(await countEvents(submitter, "reached-medium")).toBe(1)
		expect(await countEvents(submitter, "reached-high")).toBe(0)
	})

	it("awards both reached-medium and reached-high when a lyric reaches high confidence", async () => {
		const submitter = await insertUser()
		const lyricId = await insertLyric(submitter, "vidHigh")
		await upvote(lyricId, 1.0, -0.5)
		await upvote(lyricId, 1.0, 0.5)
		await upvote(lyricId, 1.0, 0.5)

		await recalculateScore(env, lyricId)

		expect(await confidenceOf(lyricId)).toBe("high")
		expect(await countEvents(submitter, "reached-medium")).toBe(1)
		expect(await eventDelta(submitter, "reached-medium")).toBe(20)
		expect(await countEvents(submitter, "reached-high")).toBe(1)
		expect(await eventDelta(submitter, "reached-high")).toBe(20)

		await recalculateScore(env, lyricId)

		expect(await countEvents(submitter, "reached-medium")).toBe(1)
		expect(await countEvents(submitter, "reached-high")).toBe(1)
	})

	it("counts a council member's downvote as a standing vote before standing is refreshed", async () => {
		const lyricId = await insertLyric(await insertUser(), "vidCouncilDown")
		const member = await insertUser()
		await pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')", [
			member,
		])
		const castAt = config.standing.scoredVotesFrom + 60
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at) VALUES ($1, $2, -1, 0, $3, $3)",
			[lyricId, member, castAt]
		)

		await recalculateScore(env, lyricId)

		expect(
			await one("SELECT downvotes, standing_down FROM lyrics WHERE id = $1", [lyricId])
		).toEqual({ downvotes: 1, standing_down: 1 })
	})

	describe("discounted keys", () => {
		const discount = (userId: number) =>
			pool.query("UPDATE users SET votes_discounted_at = 1 WHERE id = $1", [userId])

		async function voteFrom(lyricId: number, vote: 1 | -1): Promise<number> {
			const voterId = await insertUser()
			await pool.query(
				"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,$3,0)",
				[lyricId, voterId, vote]
			)
			return voterId
		}

		it("recalculateScore drops a discounted key's vote from score and counts", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidDiscounted")
			await discount(await voteFrom(lyricId, 1))

			await recalculateScore(env, lyricId)

			const row = await one<{
				effective_score: number
				vote_count: number
				upvotes: number
				confidence: string
			}>("SELECT effective_score, vote_count, upvotes, confidence FROM lyrics WHERE id = $1", [
				lyricId,
			])
			expect(row).toEqual({ effective_score: 0, vote_count: 0, upvotes: 0, confidence: "low" })
		})

		it("keeps honest votes when a discounted key votes on the same lyric", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidMixed")
			await voteFrom(lyricId, 1)
			await voteFrom(lyricId, 1)
			await voteFrom(lyricId, 1)
			await discount(await voteFrom(lyricId, -1))

			await recalculateScore(env, lyricId)

			expect(await confidenceOf(lyricId)).toBe("medium")
			expect(await num("SELECT vote_count n FROM lyrics WHERE id = $1", [lyricId])).toBe(3)
		})

		it("awardConsensusVotes skips a discounted key", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidConsensusDiscounted")
			const honest = await voteFrom(lyricId, 1)
			const sock = await voteFrom(lyricId, 1)
			await discount(sock)
			await pool.query("UPDATE lyrics SET effective_score = 0.9, vote_count = 3 WHERE id = $1", [
				lyricId,
			])
			await seedVerdictConfirmer(pool, lyricId, 1)

			await awardConsensusVotes(env)

			expect(await countEvents(honest, "consensus-vote")).toBe(1)
			expect(await countEvents(sock, "consensus-vote")).toBe(0)
		})
	})

	describe("first-for-song", () => {
		const FIRST = config.gamification.xp.weights.firstForSong

		it("awards first-for-song when the earliest lyric for a video reaches medium confidence", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidFirst")
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)

			await recalculateScore(env, lyricId)

			expect(await confidenceOf(lyricId)).toBe("medium")
			expect(await countEvents(submitter, "first-for-song")).toBe(1)
			expect(await eventDelta(submitter, "first-for-song")).toBe(FIRST)

			await recalculateScore(env, lyricId)
			expect(await countEvents(submitter, "first-for-song")).toBe(1)
		})

		it("regression: does not award first-for-song while the earliest lyric stays low confidence", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidStillLow")
			await upvote(lyricId, 1.0, 0)

			await recalculateScore(env, lyricId)

			expect(await confidenceOf(lyricId)).toBe("low")
			expect(await countEvents(submitter, "first-for-song")).toBe(0)
		})

		it("does not award first-for-song to a later variant that reaches medium", async () => {
			const first = await insertUser()
			const second = await insertUser()
			await insertLyric(first, "vidVariants")
			const secondLyric = await insertLyric(second, "vidVariants")
			await upvote(secondLyric, 1.0, 0)
			await upvote(secondLyric, 1.0, 0)
			await upvote(secondLyric, 1.0, 0)

			await recalculateScore(env, secondLyric)

			expect(await confidenceOf(secondLyric)).toBe("medium")
			expect(await countEvents(second, "first-for-song")).toBe(0)
		})
	})

	describe("edge cases", () => {
		it("emits no events for a submitter-less lyric that reaches medium", async () => {
			const lyricId = await insertLyric(null, "vidNoSubmitter")
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)

			await recalculateScore(env, lyricId)

			expect(await confidenceOf(lyricId)).toBe("medium")
			expect(await num("SELECT count(*)::int n FROM contribution_events")).toBe(0)
		})

		it("emits no events for a lyric that stays low confidence", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidLow")
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)

			await recalculateScore(env, lyricId)

			expect(await confidenceOf(lyricId)).toBe("low")
			expect(await countEvents(submitter, "reached-medium")).toBe(0)
			expect(await countEvents(submitter, "reached-high")).toBe(0)
		})
	})

	describe("insert-only ratchet invariants", () => {
		it("adds reached-high on a later upgrade without re-crediting reached-medium", async () => {
			const submitter = await insertUser()
			await insertLyric(await insertUser(), "vidMediumThenHigh")
			const lyricId = await insertLyric(submitter, "vidMediumThenHigh")
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)

			await recalculateScore(env, lyricId)

			expect(await confidenceOf(lyricId)).toBe("medium")
			expect(await countEvents(submitter, "reached-medium")).toBe(1)
			expect(await countEvents(submitter, "reached-high")).toBe(0)

			await upvote(lyricId, 1.0, -0.5)

			await recalculateScore(env, lyricId)

			expect(await confidenceOf(lyricId)).toBe("high")
			expect(await countEvents(submitter, "reached-medium")).toBe(1)
			expect(await countEvents(submitter, "reached-high")).toBe(1)
			expect(await getXp(env, submitter)).toBe(40)
		})

		it("does not claw back reached-medium when a lyric drops back to low", async () => {
			const submitter = await insertUser()
			await insertLyric(await insertUser(), "vidMediumThenLow")
			const lyricId = await insertLyric(submitter, "vidMediumThenLow")
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)

			await recalculateScore(env, lyricId)

			expect(await confidenceOf(lyricId)).toBe("medium")
			expect(await countEvents(submitter, "reached-medium")).toBe(1)

			await pool.query(
				"DELETE FROM votes WHERE lyrics_id = $1 AND id IN (SELECT id FROM votes WHERE lyrics_id = $1 ORDER BY id LIMIT 2)",
				[lyricId]
			)

			await recalculateScore(env, lyricId)

			expect(await confidenceOf(lyricId)).toBe("low")
			expect(await countEvents(submitter, "reached-medium")).toBe(1)
			expect(await countEvents(submitter, "reached-high")).toBe(0)
			expect(await getXp(env, submitter)).toBe(20)
		})
	})

	async function councilDownvote(lyricsId: number): Promise<number> {
		const voterId = await insertUser()
		await pool.query("UPDATE users SET standing_at = 1 WHERE id = $1", [voterId])
		await pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'test')", [
			voterId,
		])
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,-1,0)",
			[lyricsId, voterId]
		)
		return voterId
	}

	const hiddenSince = async (lyricsId: number): Promise<number | null> =>
		(
			await one<{ vote_hidden_since: number | null }>(
				"SELECT vote_hidden_since FROM lyrics WHERE id = $1",
				[lyricsId]
			)
		).vote_hidden_since

	const reputationOf = async (userId: number): Promise<number> =>
		Number(
			(await one<{ reputation: number }>("SELECT reputation FROM users WHERE id = $1", [userId]))
				.reputation
		)

	describe("vote-hide penalty", () => {
		const isPenalized = async (lyricsId: number): Promise<boolean> =>
			(
				await one<{ reputation_penalized: boolean }>(
					"SELECT reputation_penalized FROM lyrics WHERE id = $1",
					[lyricsId]
				)
			).reputation_penalized

		async function hiddenLyric(submitter: number | null, videoId: string, hiddenFor: number) {
			const lyricId = await insertLyric(submitter, videoId)
			await councilDownvote(lyricId)
			await councilDownvote(lyricId)
			await councilDownvote(lyricId)
			await recalculateScore(env, lyricId)
			await pool.query("UPDATE lyrics SET vote_hidden_since = $2 WHERE id = $1", [
				lyricId,
				Math.floor(Date.now() / 1000) - hiddenFor,
			])
			return lyricId
		}

		it("costs reputation and xp once a lyric has been hidden for a day, without flagging it", async () => {
			const submitter = await insertUser()
			const lyricId = await hiddenLyric(submitter, "vidHideDay", 25 * 3600)

			await updateScores(env)
			await updateScores(env)

			expect(await isPenalized(lyricId)).toBe(false)
			expect(await countEvents(submitter, "penalized")).toBe(1)
			expect(await eventDelta(submitter, "penalized")).toBe(-30)
			expect(await reputationOf(submitter)).toBeCloseTo(
				config.reputation.default - config.moderation.autoHide.reputationPenalty
			)
		})

		it("costs nothing while the hide is younger than a day", async () => {
			const submitter = await insertUser()
			await hiddenLyric(submitter, "vidHideFresh", 3600)

			await updateScores(env)

			expect(await countEvents(submitter, "penalized")).toBe(0)
			expect(await reputationOf(submitter)).toBeCloseTo(config.reputation.default)
		})

		it("lifts the reputation and xp penalty when the hide ends", async () => {
			const submitter = await insertUser()
			const lyricId = await hiddenLyric(submitter, "vidHideLift", 25 * 3600)
			await updateScores(env)
			expect(await countEvents(submitter, "penalized")).toBe(1)

			for (let i = 0; i < 3; i++) await upvote(lyricId, 1.0, 0)
			await recalculateScore(env, lyricId)
			expect(await hiddenSince(lyricId)).toBeNull()
			await updateScores(env)

			expect(await countEvents(submitter, "penalized")).toBe(0)
			expect(await reputationOf(submitter)).toBeCloseTo(config.reputation.default)
		})

		it("keeps the penalty of a lyric removed by an admin after its hide ends", async () => {
			const submitter = await insertUser()
			const lyricId = await hiddenLyric(submitter, "vidHideAdmin", 25 * 3600)
			await updateScores(env)
			await pool.query(
				"UPDATE lyrics SET reputation_penalized = TRUE, deleted_at = 1, deleted_by_user_id = $2, deleted_by_role = 'admin' WHERE id = $1",
				[lyricId, submitter]
			)

			await updateScores(env)

			expect(await countEvents(submitter, "penalized")).toBe(1)
			expect(await reputationOf(submitter)).toBeCloseTo(
				config.reputation.default - config.moderation.autoHide.reputationPenalty
			)
		})

		describe("edge cases", () => {
			it("emits no penalized event for a submitter-less hidden lyric", async () => {
				await hiddenLyric(null, "vidAutoHideNull", 25 * 3600)

				await updateScores(env)

				expect(
					await num("SELECT count(*)::int n FROM contribution_events WHERE kind = 'penalized'")
				).toBe(0)
			})
		})
	})

	describe("awardConsensusVotes", () => {
		async function castVote(
			lyricsId: number,
			vote: number,
			isSelfVote: number
		): Promise<{ voterId: number; voteId: number }> {
			const voterId = await insertUser()
			const row = await one<{ id: number }>(
				"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,$3,$4) RETURNING id",
				[lyricsId, voterId, vote, isSelfVote]
			)
			return { voterId, voteId: row.id }
		}

		async function setScore(
			lyricId: number,
			effectiveScore: number,
			voteCount: number
		): Promise<void> {
			await pool.query("UPDATE lyrics SET effective_score = $1, vote_count = $2 WHERE id = $3", [
				effectiveScore,
				voteCount,
				lyricId,
			])
			if (Math.abs(effectiveScore) > 0.5 && voteCount >= 3) {
				await seedVerdictConfirmer(pool, lyricId, effectiveScore > 0 ? 1 : -1)
			}
		}

		const consensusCount = (userId: number): Promise<number> =>
			countEvents(userId, "consensus-vote")

		const refIdOf = (userId: number): Promise<number> =>
			num(
				"SELECT ref_id::int n FROM contribution_events WHERE user_id = $1 AND kind = 'consensus-vote'",
				[userId]
			)

		const refTypeOf = (userId: number): Promise<string> =>
			one<{ ref_type: string }>(
				"SELECT ref_type FROM contribution_events WHERE user_id = $1 AND kind = 'consensus-vote'",
				[userId]
			).then((r) => r.ref_type)

		it("credits each agreeing non-self voter on a decisive lyric and nobody else", async () => {
			const submitter = await insertUser()
			const decisive = await insertLyric(submitter, "vidConsensusYes")
			await setScore(decisive, 1.0, 3)

			const agreeA = await castVote(decisive, 1, 0)
			const agreeB = await castVote(decisive, 1, 0)
			const disagree = await castVote(decisive, -1, 0)
			const selfAgree = await castVote(decisive, 1, 1)

			const nonDecisive = await insertLyric(submitter, "vidConsensusNo")
			await setScore(nonDecisive, 0.3, 3)
			const nonDecisiveVoter = await castVote(nonDecisive, 1, 0)

			await awardConsensusVotes(env)

			expect(await consensusCount(agreeA.voterId)).toBe(1)
			expect(await consensusCount(agreeB.voterId)).toBe(1)
			expect(await eventDelta(agreeA.voterId, "consensus-vote")).toBe(2)
			expect(await eventDelta(agreeB.voterId, "consensus-vote")).toBe(2)
			expect(await refIdOf(agreeA.voterId)).toBe(decisive)
			expect(await refIdOf(agreeB.voterId)).toBe(decisive)
			expect(await refTypeOf(agreeA.voterId)).toBe("lyric")
			expect(await getXp(env, agreeA.voterId)).toBe(2)
			expect(await getXp(env, agreeB.voterId)).toBe(2)

			expect(await consensusCount(disagree.voterId)).toBe(0)
			expect(await getXp(env, disagree.voterId)).toBe(0)
			expect(await consensusCount(selfAgree.voterId)).toBe(0)
			expect(await getXp(env, selfAgree.voterId)).toBe(0)
			expect(await consensusCount(nonDecisiveVoter.voterId)).toBe(0)
			expect(await getXp(env, nonDecisiveVoter.voterId)).toBe(0)
		})

		it("does not credit a vote beyond the first earlyVoters", async () => {
			const submitter = await insertUser()
			const decisive = await insertLyric(submitter, "vidConsensusLate")
			await setScore(decisive, 1.0, 3)
			const early = []
			for (let i = 0; i < config.standing.earlyVoters; i++)
				early.push(await castVote(decisive, 1, 0))
			const late = await castVote(decisive, 1, 0)
			await pool.query("UPDATE votes SET first_cast_at = first_cast_at + 60 WHERE id = $1", [
				late.voteId,
			])

			await awardConsensusVotes(env)

			expect(await consensusCount(early[0].voterId)).toBe(1)
			expect(await consensusCount(late.voterId)).toBe(0)
		})

		it("is idempotent across repeated runs", async () => {
			const submitter = await insertUser()
			const decisive = await insertLyric(submitter, "vidConsensusIdem")
			await setScore(decisive, 1.0, 3)
			const agree = await castVote(decisive, 1, 0)

			await awardConsensusVotes(env)
			await awardConsensusVotes(env)

			expect(await consensusCount(agree.voterId)).toBe(1)
			expect(await getXp(env, agree.voterId)).toBe(2)
		})

		describe("invariants", () => {
			it("credits a downvote that agrees with a negative consensus", async () => {
				const submitter = await insertUser()
				const decisive = await insertLyric(submitter, "vidConsensusNeg")
				await setScore(decisive, -1.0, 3)
				const agree = await castVote(decisive, -1, 0)
				const disagree = await castVote(decisive, 1, 0)

				await awardConsensusVotes(env)

				expect(await consensusCount(agree.voterId)).toBe(1)
				expect(await getXp(env, agree.voterId)).toBe(2)
				expect(await consensusCount(disagree.voterId)).toBe(0)
			})

			it("skips a lyric below the vote-count threshold even when the score is decisive", async () => {
				const submitter = await insertUser()
				const thin = await insertLyric(submitter, "vidConsensusThin")
				await setScore(thin, 1.0, 2)
				const agree = await castVote(thin, 1, 0)

				await awardConsensusVotes(env)

				expect(await consensusCount(agree.voterId)).toBe(0)
				expect(await getXp(env, agree.voterId)).toBe(0)
			})

			it("skips a lyric whose score sits exactly on the 0.5 threshold", async () => {
				const submitter = await insertUser()
				const boundary = await insertLyric(submitter, "vidConsensusBoundary")
				await setScore(boundary, 0.5, 3)
				const agree = await castVote(boundary, 1, 0)

				await awardConsensusVotes(env)

				expect(await consensusCount(agree.voterId)).toBe(0)
				expect(await getXp(env, agree.voterId)).toBe(0)
			})

			it("regression: a flipped vote keeps its earned consensus xp and is not re-credited", async () => {
				const submitter = await insertUser()
				const decisive = await insertLyric(submitter, "vidConsensusFlip")
				await setScore(decisive, 1.0, 3)
				const agree = await castVote(decisive, 1, 0)

				await awardConsensusVotes(env)

				expect(await consensusCount(agree.voterId)).toBe(1)
				expect(await getXp(env, agree.voterId)).toBe(2)

				await pool.query("UPDATE votes SET vote = -1 WHERE id = $1", [agree.voteId])

				await awardConsensusVotes(env)

				expect(await consensusCount(agree.voterId)).toBe(1)
				expect(await getXp(env, agree.voterId)).toBe(2)
			})

			it("regression: un-voting then re-voting the same lyric does not re-credit consensus xp", async () => {
				const submitter = await insertUser()
				const decisive = await insertLyric(submitter, "vidConsensusRevote")
				await setScore(decisive, 1.0, 3)
				const agree = await castVote(decisive, 1, 0)

				await awardConsensusVotes(env)
				expect(await consensusCount(agree.voterId)).toBe(1)
				expect(await getXp(env, agree.voterId)).toBe(2)

				// removeVote deletes the row; a re-cast inserts a fresh vote id
				await pool.query("DELETE FROM votes WHERE id = $1", [agree.voteId])
				await pool.query(
					"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1, $2, 1, 0)",
					[decisive, agree.voterId]
				)

				await awardConsensusVotes(env)

				expect(await consensusCount(agree.voterId)).toBe(1)
				expect(await getXp(env, agree.voterId)).toBe(2)
			})
		})
	})

	describe("badge evaluation", () => {
		const badgeTierFor = (userId: number, badgeKey: string): Promise<number | null | undefined> =>
			pool
				.query("SELECT tier FROM badge_awards WHERE user_id = $1 AND badge_key = $2", [
					userId,
					badgeKey,
				])
				.then((r) => (r.rows[0] ? (r.rows[0].tier as number | null) : undefined))

		it("awards verified-contributor to a submitter whose lyric reaches medium and stays idempotent", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidBadgeMedium")
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)
			await upvote(lyricId, 1.0, 0)

			const result = await updateScores(env)

			expect(await confidenceOf(lyricId)).toBe("medium")
			expect(await badgeTierFor(submitter, "verified-contributor")).toBe(1)

			const entry = result.awarded.find((a) => a.userId === submitter)
			expect(entry).toBeDefined()
			expect(entry?.badges.map((b) => b.key)).toContain("verified-contributor")

			const second = await updateScores(env)
			expect(second.awarded.find((a) => a.userId === submitter)).toBeUndefined()
		})
	})

	describe("vote counts", () => {
		const countsOf = (lyricsId: number) =>
			one<{ upvotes: number; downvotes: number; score: number; vote_count: number }>(
				"SELECT upvotes, downvotes, score, vote_count FROM lyrics WHERE id = $1",
				[lyricsId]
			)

		it("regression: concurrent votes leave the counts equal to the counted votes", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidConcurrent")
			const voters = await Promise.all(Array.from({ length: 21 }, () => insertUser()))
			await pool.query("UPDATE users SET standing_at = 1 WHERE id = ANY($1::int[])", [voters])
			await pool.query("UPDATE users SET votes_discounted_at = 1 WHERE id = ANY($1::int[])", [
				voters.filter((_, i) => i % 2 === 1 || i === 20),
			])
			const burst = voters.slice(0, 20)
			const struckLate = voters[20]

			await Promise.all(
				burst.map((voter, i) => castVote(env, lyricId, voter, i % 3 === 0 ? -1 : 1))
			)
			while (pool.idleCount < pool.totalCount) await new Promise((r) => setTimeout(r, 5))
			await castVote(env, lyricId, struckLate, 1)

			expect(await countsOf(lyricId)).toEqual({
				upvotes: 6,
				downvotes: 4,
				score: 2,
				vote_count: 10,
			})
		})

		it("regression: a vote returns only once the counts include it, even when it loses the lock", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidReadAfter")
			const voters = await Promise.all(Array.from({ length: 8 }, () => insertUser()))
			const returned: number[] = []
			const seen: { returnedBefore: number; upvotes: number }[] = []

			await Promise.all(
				voters.map(async (voter) => {
					await castVote(env, lyricId, voter, 1)
					returned.push(voter)
					const returnedBefore = returned.length
					seen.push({ returnedBefore, upvotes: (await countsOf(lyricId)).upvotes })
				})
			)

			for (const read of seen) expect(read.upvotes).toBeGreaterThanOrEqual(read.returnedBefore)
		})

		it("regression: a double click records one vote and answers like a repeat vote", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidDoubleTap")
			const voter = await insertUser()
			const firstClick = await pool.connect()
			let secondClick: Promise<{ success: boolean; message: string }>
			try {
				await firstClick.query("BEGIN")
				await firstClick.query(
					"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1, $2, 1, 0)",
					[lyricId, voter]
				)
				secondClick = castVote(env, lyricId, voter, 1)
				await new Promise((r) => setTimeout(r, 200))
				await firstClick.query("COMMIT")
			} finally {
				firstClick.release()
			}

			expect(await secondClick).toEqual({
				success: false,
				message: "Already voted",
				countsAt: null,
			})
			const rows = await pool.query("SELECT vote FROM votes WHERE lyrics_id = $1", [lyricId])
			expect(rows.rows).toEqual([{ vote: 1 }])
		})

		it("regression: a vote change racing the same user's removal still stores the vote", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidChangeRace")
			const voter = await insertUser()
			await castVote(env, lyricId, voter, 1)
			const removal = await pool.connect()
			let change: Promise<{ success: boolean; message: string }>
			try {
				await removal.query("BEGIN")
				await removal.query("DELETE FROM votes WHERE lyrics_id = $1 AND user_id = $2", [
					lyricId,
					voter,
				])
				change = castVote(env, lyricId, voter, -1)
				await new Promise((r) => setTimeout(r, 200))
				await removal.query("COMMIT")
			} finally {
				removal.release()
			}

			expect(await change).toEqual({ success: true, message: "Vote recorded", countsAt: null })
			const rows = await pool.query("SELECT vote FROM votes WHERE lyrics_id = $1", [lyricId])
			expect(rows.rows).toEqual([{ vote: -1 }])
		})

		it("regression: a removal that loses the race to another removal answers no vote to remove", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidRemoveRace")
			const voter = await insertUser()
			await castVote(env, lyricId, voter, 1)
			const firstRemoval = await pool.connect()
			let secondRemoval: Promise<{ success: boolean; message: string }>
			try {
				await firstRemoval.query("BEGIN")
				await firstRemoval.query("DELETE FROM votes WHERE lyrics_id = $1 AND user_id = $2", [
					lyricId,
					voter,
				])
				secondRemoval = removeVote(env, lyricId, voter)
				await new Promise((r) => setTimeout(r, 200))
				await firstRemoval.query("COMMIT")
			} finally {
				firstRemoval.release()
			}

			expect(await secondRemoval).toEqual({ success: false, message: "No vote to remove" })
		})

		const isStale = async (lyricsId: number): Promise<boolean> =>
			(
				await one<{ stale: boolean }>(
					"SELECT score_gen <> score_done_gen AS stale FROM lyrics WHERE id = $1",
					[lyricsId]
				)
			).stale

		it("a recalc that loses the lock leaves the lyric stale for the holder to rerun", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidContended")
			await upvote(lyricId, 1.0, 0)
			await recalculateScore(env, lyricId)

			const holder = await pool.connect()
			try {
				await holder.query("BEGIN")
				await holder.query("SELECT pg_advisory_xact_lock($1, $2)", [LOCK_NAMESPACE.recalc, lyricId])
				await upvote(lyricId, 1.0, 0)

				await recalculateScore(env, lyricId)

				expect(await countsOf(lyricId)).toMatchObject({ upvotes: 1, vote_count: 1 })
				expect(await isStale(lyricId)).toBe(true)
				await holder.query("COMMIT")
			} finally {
				holder.release()
			}
			await pool.query("UPDATE votes SET created_at = created_at - 86400 WHERE lyrics_id = $1", [
				lyricId,
			])

			await updateScores(env)

			expect(await countsOf(lyricId)).toMatchObject({ upvotes: 2, vote_count: 2 })
			expect(await isStale(lyricId)).toBe(false)
		})

		it("a vote is not blocked while a recalc pass is computing", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidComputing")
			await upvote(lyricId, 1.0, 0)
			await recalculateScore(env, lyricId)
			const voter = await insertUser()
			const impatient = new Pool({ connectionString: url, options: "-c lock_timeout=300" })
			const holder = await pool.connect()
			try {
				await holder.query("BEGIN")
				await holder.query("SELECT pg_advisory_xact_lock($1, $2)", [LOCK_NAMESPACE.recalc, lyricId])
				await holder.query("SELECT score_gen, video_id, submitter_id FROM lyrics WHERE id = $1", [
					lyricId,
				])
				await holder.query("SELECT vote FROM votes WHERE lyrics_id = $1", [lyricId])

				const result = await castVote({ ...env, DB: new D1Compat(impatient) }, lyricId, voter, 1)

				expect(result).toEqual({ success: true, message: "Vote recorded", countsAt: null })
				expect(await isStale(lyricId)).toBe(true)
				await holder.query("COMMIT")
			} finally {
				holder.release()
				await impatient.end()
			}

			await recalculateScore(env, lyricId)

			expect(await countsOf(lyricId)).toMatchObject({ upvotes: 2, vote_count: 2 })
			expect(await isStale(lyricId)).toBe(false)
		})
	})

	describe("scored votes", () => {
		const FROM = config.standing.scoredVotesFrom

		const scoreOf = (lyricsId: number) =>
			one<{ effective_score: number; vote_count: number; upvotes: number; downvotes: number }>(
				"SELECT effective_score, vote_count, upvotes, downvotes FROM lyrics WHERE id = $1",
				[lyricsId]
			)

		async function voteAt(lyricsId: number, value: 1 | -1, at: number, standing = false) {
			const voterId = await insertUser()
			if (standing) await pool.query("UPDATE users SET standing_at = 1 WHERE id = $1", [voterId])
			await pool.query(
				"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at) VALUES ($1, $2, $3, 0, $4, $4)",
				[lyricsId, voterId, value, at]
			)
			return voterId
		}

		it("scores a negative vote from a voter without standing only when cast before scoredVotesFrom", async () => {
			const lyricId = await insertLyric(await insertUser(), "vidScoredMix")
			for (let i = 0; i < 3; i++) await voteAt(lyricId, 1, FROM + 60)
			await voteAt(lyricId, -1, FROM - 60)
			await voteAt(lyricId, -1, FROM + 60)
			await voteAt(lyricId, -1, FROM + 60, true)

			await recalculateScore(env, lyricId)

			expect(await scoreOf(lyricId)).toEqual({
				effective_score: 0.2,
				vote_count: 5,
				upvotes: 3,
				downvotes: 2,
			})
		})

		it("stops scoring a voter's later negative votes once they lose standing", async () => {
			const lyricId = await insertLyric(await insertUser(), "vidScoredLost")
			await voteAt(lyricId, 1, FROM + 60)
			await voteAt(lyricId, -1, FROM + 60, true)
			await recalculateScore(env, lyricId)
			expect(await scoreOf(lyricId)).toMatchObject({ effective_score: 0, downvotes: 1 })

			await prepareStanding(env)

			expect(await scoreOf(lyricId)).toMatchObject({ effective_score: 1, downvotes: 0 })
		})

		it("opens a vote case from counted votes that are not scored, without hiding", async () => {
			const lyricId = await insertLyric(await insertUser(), "vidScoredCase")
			for (let i = 0; i < 3; i++) await voteAt(lyricId, -1, FROM + 60)

			await recalculateScore(env, lyricId)

			expect(await hiddenSince(lyricId)).toBeNull()
			expect(
				await num(
					"SELECT COUNT(*)::int n FROM report_cases WHERE lyrics_id = $1 AND source = 'votes' AND status = 'open'",
					[lyricId]
				)
			).toBe(1)
		})

		it("ends a hide kept only by negative votes that do not score", async () => {
			const lyricId = await insertLyric(await insertUser(), "vidScoredKeep")
			await voteAt(lyricId, -1, FROM + 60)
			await voteAt(lyricId, -1, FROM + 60)
			await pool.query("UPDATE lyrics SET vote_hidden_since = 1700000000 WHERE id = $1", [lyricId])

			await recalculateScore(env, lyricId)

			expect(await hiddenSince(lyricId)).toBeNull()
		})

		it("recalculates a lyric whose stored counts differ from its scored votes", async () => {
			const lyricId = await insertLyric(await insertUser(), "vidScoredDrift")
			await voteAt(lyricId, 1, FROM + 60)
			await voteAt(lyricId, -1, FROM + 60)
			await pool.query(
				"UPDATE lyrics SET effective_score = 0, vote_count = 2, upvotes = 1, downvotes = 1, score = 0 WHERE id = $1",
				[lyricId]
			)

			expect(await resyncVoteCounts(env)).toEqual({ repaired: 1 })
			expect(await scoreOf(lyricId)).toEqual({
				effective_score: 1,
				vote_count: 1,
				upvotes: 1,
				downvotes: 0,
			})
		})
	})

	describe("vote_hidden_since", () => {
		it("hides once two standing voters are among the downvotes, keeps it while it stays hidden and clears it once it is not", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidHiddenSince")
			await councilDownvote(lyricId)
			await councilDownvote(lyricId)
			await councilDownvote(lyricId)

			await recalculateScore(env, lyricId)
			expect(await hiddenSince(lyricId)).not.toBeNull()

			await pool.query("UPDATE lyrics SET vote_hidden_since = 1700000000 WHERE id = $1", [lyricId])
			await recalculateScore(env, lyricId)
			expect(await hiddenSince(lyricId)).toBe(1700000000)

			for (let i = 0; i < 5; i++) await upvote(lyricId, 1.0, 0)
			await recalculateScore(env, lyricId)
			expect(await hiddenSince(lyricId)).toBeNull()
		})

		it("regression: the score and boot jobs lift a stale hide on a lyric that needs no recalculation", async () => {
			const submitter = await insertUser()
			for (const run of [updateScores, prepareStanding]) {
				const lyricId = await insertLyric(submitter, `vid${run.name}`)
				await pool.query("UPDATE lyrics SET vote_hidden_since = 1700000000 WHERE id = $1", [
					lyricId,
				])
				await run(env)
				expect(await hiddenSince(lyricId), run.name).toBeNull()
			}
		})

		it("does not hide on downvotes from voters without standing", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidNoStanding")
			await councilDownvote(lyricId)
			for (let i = 0; i < 4; i++) await downvote(lyricId, 1.0, 0)

			await recalculateScore(env, lyricId)

			expect(await hiddenSince(lyricId)).toBeNull()
			expect(
				await one("SELECT standing_up, standing_down FROM lyrics WHERE id = $1", [lyricId])
			).toEqual({ standing_up: 0, standing_down: 1 })
		})

		it("regression: a short unhide does not restart the hide clock", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidShortGap")
			await councilDownvote(lyricId)
			await councilDownvote(lyricId)
			await councilDownvote(lyricId)
			await recalculateScore(env, lyricId)
			const since = Math.floor(Date.now() / 1000) - 23 * 3600
			await pool.query("UPDATE lyrics SET vote_hidden_since = $2 WHERE id = $1", [lyricId, since])

			const sock = await insertUser()
			await pool.query(
				"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,1,0)",
				[lyricId, sock]
			)
			await recalculateScore(env, lyricId)
			expect(await hiddenSince(lyricId)).toBeNull()

			await pool.query("DELETE FROM votes WHERE lyrics_id = $1 AND user_id = $2", [lyricId, sock])
			await recalculateScore(env, lyricId)
			expect(await hiddenSince(lyricId)).toBe(since)
		})

		it("starts a new hide clock when the lyric was visible for longer than the grace period", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidLongGap")
			await councilDownvote(lyricId)
			await councilDownvote(lyricId)
			await councilDownvote(lyricId)
			const longAgo = Math.floor(Date.now() / 1000) - 10 * 86400
			await pool.query(
				"UPDATE lyrics SET vote_unhidden_at = $2, vote_last_hidden_since = $3 WHERE id = $1",
				[lyricId, longAgo, longAgo - 86400]
			)

			await recalculateScore(env, lyricId)

			expect(await hiddenSince(lyricId)).toBeGreaterThan(longAgo)
		})

		it("regression: a hide held up only by the submitter's own downvote ends", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidSelfHide")
			await pool.query("UPDATE users SET standing_at = 1 WHERE id = $1", [submitter])
			await pool.query(
				"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,-1,1)",
				[lyricId, submitter]
			)
			await councilDownvote(lyricId)
			await pool.query("UPDATE lyrics SET vote_hidden_since = 1700000000 WHERE id = $1", [lyricId])

			await recalculateScore(env, lyricId)

			expect(await hiddenSince(lyricId)).toBeNull()
		})

		it("keeps an existing hide while the downvote share holds, below the count that starts one", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidKeepHide")
			await councilDownvote(lyricId)
			await councilDownvote(lyricId)
			await pool.query("UPDATE lyrics SET vote_hidden_since = 1700000000 WHERE id = $1", [lyricId])

			await updateScores(env)
			expect(await hiddenSince(lyricId)).toBe(1700000000)

			await upvote(lyricId, 1.0, 0)
			await recalculateScore(env, lyricId)
			expect(await hiddenSince(lyricId)).toBeNull()
		})

		it("never hides a lyric with only two downvotes, however old", async () => {
			const submitter = await insertUser()
			const lyricId = await insertLyric(submitter, "vidAgesHidden")
			await councilDownvote(lyricId)
			await councilDownvote(lyricId)
			const fourDaysAgo = Math.floor(Date.now() / 1000) - 4 * 86400
			await pool.query("UPDATE lyrics SET created_at = $1 WHERE id = $2", [fourDaysAgo, lyricId])

			await updateScores(env)

			expect(await hiddenSince(lyricId)).toBeNull()
		})

		it("regression: a burst of fresh keys downvoting a curator hides nothing and costs nothing", async () => {
			const curator = await insertUser()
			const lyrics = [
				await insertLyric(curator, "vidBurstA"),
				await insertLyric(curator, "vidBurstB"),
			]
			for (const lyricId of lyrics) {
				for (let i = 0; i < 3; i++) await upvote(lyricId, 1.0, 0)
				await recalculateScore(env, lyricId)
			}
			for (let k = 0; k < 15; k++) {
				const key = await insertUser()
				for (const lyricId of lyrics) await castVote(env, lyricId, key, -1)
			}

			await updateScores(env)
			await updateScores(env)

			for (const lyricId of lyrics) expect(await hiddenSince(lyricId)).toBeNull()
			expect(await countEvents(curator, "penalized")).toBe(0)
			expect(await reputationOf(curator)).toBeCloseTo(config.reputation.default)
		}, 20_000)
	})
})
