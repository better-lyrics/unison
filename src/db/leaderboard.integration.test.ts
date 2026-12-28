import { readFileSync } from "node:fs"
import { COMMUNITY_KEY_ID, config } from "@/config"
import { AVATAR_PRESETS } from "@/db/avatar-presets"
import { D1Compat } from "@/infra/database"
import { checkSoleConfirmers } from "@/jobs/board-credit"
import { makeMemoryCache, wipeCouncilTables } from "@/test/integration-harness"
import type { Env } from "@/types"
import { levelForXp } from "@/utils/xp"
import pg from "pg"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { getXpForUsers } from "./contribution-events"
import { getCuratorLeaderboard, getCuratorRank } from "./leaderboard"

const { Pool } = pg

const shouldRun = process.env.RUN_INTEGRATION === "1"
const describeIntegration = shouldRun ? describe : describe.skip

const TOTAL = 61
const SCAN = config.requests.leaderboard.rankScanLimit
const thresholds = config.gamification.xp.levelThresholds
const DEFAULT_CREDIT_FROM = config.board.creditFrom
const CREDIT_FROM = Math.floor(Date.now() / 1000) - 3600
const BEFORE_CREDIT = CREDIT_FROM - 86400
const now = () => Math.floor(Date.now() / 1000)

describeIntegration("curator leaderboard (integration)", () => {
	const url = process.env.INTEGRATION_DATABASE_URL ?? process.env.DATABASE_URL
	let pool: pg.Pool
	let env: Env

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
		(await pool.query(sql, params)).rows[0] as T

	beforeAll(async () => {
		Object.assign(config.board, { creditFrom: CREDIT_FROM })
		if (!url) throw new Error("INTEGRATION_DATABASE_URL or DATABASE_URL is required")
		pool = new Pool({ connectionString: url })
		const schema = readFileSync(new URL("../../schema.sql", import.meta.url), "utf-8")
		await pool.query(schema)
		const cache = {
			async get() {
				return null
			},
			async put() {},
			async delete() {},
		}
		env = { DB: new D1Compat(pool), CACHE: cache } as unknown as Env
	})

	afterAll(async () => {
		Object.assign(config.board, { creditFrom: DEFAULT_CREDIT_FROM })
		await pool.end()
	})

	async function wipe() {
		await pool.query("DELETE FROM boosts")
		await pool.query("DELETE FROM badge_awards")
		await pool.query("DELETE FROM committee_members")
		await pool.query("DELETE FROM contribution_events")
		await pool.query("DELETE FROM migration_requests")
		await pool.query("DELETE FROM request_fulfillments")
		await pool.query("DELETE FROM lyrics_requests")
		await pool.query("DELETE FROM requested_songs")
		await pool.query("DELETE FROM votes")
		await pool.query("DELETE FROM reports")
		await pool.query("DELETE FROM lyrics")
		await pool.query("DELETE FROM discord_links")
		await wipeCouncilTables(pool)
		await pool.query("DELETE FROM users")
		await pool.query("DELETE FROM public_keys")
		await pool.query("DELETE FROM song_artwork")
		await pool.query("DELETE FROM song_ai_labels")
	}

	let listener: number
	let userSeq = 0

	async function seedUser(
		opts: { keyId?: string; createdAt?: number; standing?: boolean } = {}
	): Promise<{ id: number; keyId: string }> {
		const keyId = opts.keyId ?? `listener-${++userSeq}`
		const user = await one<{ id: number }>(
			"INSERT INTO users (key_id, created_at, standing_at) VALUES ($1, $2, $3) RETURNING id",
			[keyId, opts.createdAt ?? 1700000000, opts.standing ? 1700000000 : null]
		)
		return { id: user.id, keyId }
	}

	async function upvote(lyricId: number, userId: number, at: number): Promise<void> {
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, created_at, first_cast_at) VALUES ($1, $2, 1, $3, $3)",
			[lyricId, userId, at]
		)
	}

	async function insertBareLyric(
		submitterId: number,
		videoId: string,
		effectiveScore: number,
		upvotes: number
	): Promise<number> {
		const row = await one<{ id: number }>(
			`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics, format, sync_type, submitter_id, effective_score, upvotes, downvotes, vote_count)
			 VALUES ($1, 'Song', 'Artist', 180, 'song', 'artist', 'gz', 'lrc', 'linesync', $2, $3, $4, 0, $4) RETURNING id`,
			[videoId, submitterId, effectiveScore, upvotes]
		)
		return row.id
	}

	async function insertLyric(
		submitterId: number,
		videoId: string,
		effectiveScore: number,
		upvotes: number
	): Promise<number> {
		const id = await insertBareLyric(submitterId, videoId, effectiveScore, upvotes)
		await upvote(id, listener, BEFORE_CREDIT)
		return id
	}

	async function seedCurator(
		i: number,
		effectiveScore: number
	): Promise<{ id: number; keyId: string }> {
		const keyId = i.toString(16).padStart(64, "0")
		const user = await one<{ id: number }>(
			"INSERT INTO users (key_id, created_at) VALUES ($1, 1700000000) RETURNING id",
			[keyId]
		)
		await insertLyric(user.id, `vid${i}`, effectiveScore, 5)
		return { id: user.id, keyId }
	}

	async function seedXp(userId: number, delta: number, refId: number): Promise<void> {
		await pool.query(
			"INSERT INTO contribution_events (user_id, delta, kind, ref_type, ref_id) VALUES ($1, $2, 'seed', 'test', $3)",
			[userId, delta, refId]
		)
	}

	async function seedPopulation(): Promise<{ id: number; keyId: string }[]> {
		const curators: { id: number; keyId: string }[] = []
		for (let rank = 1; rank <= TOTAL; rank++) {
			curators.push(await seedCurator(rank, (TOTAL - rank + 1) * 100))
		}

		await seedXp(curators[0].id, 4500, 1)
		await seedXp(curators[3].id, 150, 1)
		await seedXp(curators[3].id, 50, 2)
		await seedXp(curators[4].id, 50, 1)

		const community = await one<{ id: number }>(
			"INSERT INTO users (key_id, created_at) VALUES ($1, 1700000000) RETURNING id",
			[COMMUNITY_KEY_ID]
		)
		await insertLyric(community.id, "vidCommunity", 1_000_000, 999)

		return curators
	}

	beforeEach(async () => {
		await wipe()
		listener = (await seedUser()).id
	})

	it("attaches tier, level, xp and xpForNext to every curator row", async () => {
		const curators = await seedPopulation()
		const rows = await getCuratorLeaderboard(env, SCAN)

		// The community account is shown (by its huge score) but sits outside the ranks.
		expect(rows).toHaveLength(TOTAL + 1)
		const real = rows.filter((r) => !r.community)
		expect(real).toHaveLength(TOTAL)
		expect(real[0].keyId).toBe(curators[0].keyId)

		expect(real[0].tier).toBe("legendary")
		expect(real[1].tier).toBe("grandmaster")
		expect(real[2].tier).toBe("master")
		expect(real[3].tier).toBe("elite")
		expect(real[4].tier).toBe("lyricist")
		expect(real[TOTAL - 1].tier).toBeNull()

		expect(real[0].xp).toBe(4500)
		expect({
			level: real[0].level,
			xpForNext: real[0].xpForNext,
			xpFloor: real[0].xpFloor,
		}).toEqual(levelForXp(4500, thresholds))
		expect({ level: real[0].level, xpForNext: real[0].xpForNext }).toEqual({
			level: 9,
			xpForNext: null,
		})

		expect(real[1].xp).toBe(0)
		expect({ level: real[1].level, xpForNext: real[1].xpForNext }).toEqual({
			level: 1,
			xpForNext: 50,
		})

		expect(real[3].xp).toBe(200)
		expect({
			level: real[3].level,
			xpForNext: real[3].xpForNext,
			xpFloor: real[3].xpFloor,
		}).toEqual(levelForXp(200, thresholds))
		expect({ level: real[3].level, xpForNext: real[3].xpForNext }).toEqual({
			level: 3,
			xpForNext: 350,
		})

		expect(real[4].xp).toBe(50)
		expect({ level: real[4].level, xpForNext: real[4].xpForNext }).toEqual({
			level: 2,
			xpForNext: 150,
		})
	})

	it("shows the community account by score but untiered, so real curators own the ranks", async () => {
		const curators = await seedPopulation()
		const rows = await getCuratorLeaderboard(env, SCAN)

		const community = rows.find((r) => r.keyId === COMMUNITY_KEY_ID)
		expect(community).toBeDefined()
		expect(community?.community).toBe(true)
		expect(community?.rank).toBe(0)
		expect(community?.tier).toBeNull()

		const real = rows.filter((r) => !r.community)
		expect(real[0].keyId).toBe(curators[0].keyId)
		expect(real[0].rank).toBe(1)
		expect(real[0].tier).toBe("legendary")
		expect(real.map((r) => r.rank)).toEqual(real.map((_, i) => i + 1))

		const rank = await getCuratorRank(env, curators[0].keyId)
		expect(rank?.rank).toBe(1)
		expect(rank?.tier).toBe("legendary")
		expect(rank?.xp).toBe(4500)
		expect(rank?.level).toBe(9)

		const communityRank = await getCuratorRank(env, COMMUNITY_KEY_ID)
		expect(communityRank?.community).toBe(true)
		expect(communityRank?.rank).toBe(0)
		expect(communityRank?.tier).toBeNull()
	})

	describe("invariants", () => {
		it("keeps every pre-existing field and adds exactly the gamification ones", async () => {
			const curators = await seedPopulation()
			const rows = await getCuratorLeaderboard(env, SCAN)

			expect(Object.keys(rows[0]).sort()).toEqual(
				[
					"keyId",
					"reputation",
					"score",
					"submissionCount",
					"totalUpvotes",
					"fulfilledCount",
					"fulfilledDemand",
					"rank",
					"community",
					"nickname",
					"discordLinked",
					"tier",
					"level",
					"xp",
					"xpForNext",
					"xpFloor",
					"badgeCount",
					"topBadge",
					"featured",
					"avatarUrl",
				].sort()
			)

			const top = rows.filter((r) => !r.community)[0]
			expect(top.keyId).toBe(curators[0].keyId)
			expect(top.reputation).toBe(1)
			expect(top.score).toBe(TOTAL * 100)
			expect(top.submissionCount).toBe(1)
			expect(top.totalUpvotes).toBe(5)
			expect(top.fulfilledCount).toBe(0)
			expect(top.fulfilledDemand).toBe(0)
			expect(top.rank).toBe(1)
			expect(top.nickname).toBeNull()
			expect(top.discordLinked).toBe(false)
			expect(top.badgeCount).toBe(0)
			expect(top.topBadge).toBeNull()
		})

		it("attaches a curator's badge count and top badge to the row and rank", async () => {
			const curators = await seedPopulation()
			await pool.query(
				"INSERT INTO badge_awards (user_id, badge_key, tier) VALUES ($1, 'verified-contributor', 3), ($1, 'community', NULL)",
				[curators[0].id]
			)

			const rows = await getCuratorLeaderboard(env, SCAN)
			const top = rows.filter((r) => !r.community)[0]
			expect(top.keyId).toBe(curators[0].keyId)
			expect(top.badgeCount).toBe(2)
			expect(top.topBadge).toEqual({
				key: "verified-contributor",
				name: "Verified Contributor",
				tier: 3,
			})

			const rank = await getCuratorRank(env, curators[0].keyId)
			expect(rank?.badgeCount).toBe(2)
			expect(rank?.topBadge).toEqual({
				key: "verified-contributor",
				name: "Verified Contributor",
				tier: 3,
			})
		})
	})

	it("counts a new AI song as a submission but gives it no positive credit", async () => {
		const { creditFrom } = config.aiSongs
		const { id: curator, keyId } = await seedUser()
		const songs = [
			{ videoId: "eQJ9IWoclhk", score: 1, at: creditFrom - 60, ai: true },
			{ videoId: "izrUfSWD4lA", score: 2, at: creditFrom, ai: true },
			{ videoId: "9iot-A3dHqg", score: -1, at: creditFrom, ai: true },
			{ videoId: "Ei8UnOPJX7w", score: 4, at: creditFrom, ai: false },
		]
		for (const song of songs) {
			const id = await insertLyric(curator, song.videoId, song.score, 1)
			await pool.query("UPDATE lyrics SET created_at = $2 WHERE id = $1", [id, song.at])
			await pool.query(
				`INSERT INTO request_fulfillments
					(video_id, lyrics_id, submitter_id, demand_snapshot, request_count_snapshot, fulfilled_at)
				 VALUES ($1, $2, $3, $4, 1, $5)`,
				[song.videoId, id, curator, song.score, song.at]
			)
			await pool.query("INSERT INTO song_ai_labels (video_id, labelled) VALUES ($1, $2)", [
				song.videoId,
				song.ai,
			])
		}

		const [row] = await getCuratorLeaderboard(env, SCAN)

		expect(row).toMatchObject({
			keyId,
			score: 4,
			submissionCount: 4,
			fulfilledCount: 2,
			fulfilledDemand: 5,
		})
	})

	describe("avatarUrl", () => {
		it("resolves each curator's chosen picture and null for the default", async () => {
			const [presetCurator, discordCurator, plainCurator] = await seedPopulation()
			const preset = AVATAR_PRESETS[0]
			await pool.query("UPDATE users SET avatar_type = 'preset', avatar_ref = $1 WHERE id = $2", [
				preset.id,
				presetCurator.id,
			])
			await pool.query(
				"UPDATE users SET avatar_type = 'discord', avatar_ref = '5550001' WHERE id = $1",
				[discordCurator.id]
			)
			await pool.query(
				"INSERT INTO discord_links (discord_id, key_id, discord_avatar) VALUES ('5550001', $1, 'h42')",
				[discordCurator.keyId]
			)

			const rows = await getCuratorLeaderboard(env, SCAN)
			const byKey = new Map(rows.map((r) => [r.keyId, r]))

			expect(byKey.get(presetCurator.keyId)?.avatarUrl).toBe(config.avatar.cdnBase + preset.file)
			expect(byKey.get(discordCurator.keyId)?.avatarUrl).toBe(
				"https://cdn.discordapp.com/avatars/5550001/h42.png?size=128"
			)
			expect(byKey.get(discordCurator.keyId)?.discordLinked).toBe(true)
			expect(byKey.get(plainCurator.keyId)?.avatarUrl).toBeNull()
		})

		it("keeps a linked curator on the default until they pick the Discord photo", async () => {
			const [curator] = await seedPopulation()
			await pool.query(
				"INSERT INTO discord_links (discord_id, key_id, discord_avatar) VALUES ('5550002', $1, 'h43')",
				[curator.keyId]
			)
			const rows = await getCuratorLeaderboard(env, SCAN)
			const row = rows.find((r) => r.keyId === curator.keyId)
			expect(row?.discordLinked).toBe(true)
			expect(row?.avatarUrl).toBeNull()
		})

		it("resolves a song pick to its cover at the avatar size", async () => {
			const [songCurator, artlessCurator] = await seedPopulation()
			await pool.query(
				"UPDATE users SET avatar_type = 'song', avatar_ref = 'dQw4w9WgXcQ' WHERE id = $1",
				[songCurator.id]
			)
			await pool.query(
				"UPDATE users SET avatar_type = 'song', avatar_ref = 'kJQP7kiw5Fk' WHERE id = $1",
				[artlessCurator.id]
			)
			await pool.query(
				"INSERT INTO song_artwork (video_id, artwork_url, checked_at) VALUES ('dQw4w9WgXcQ', $1, 0)",
				["https://yt3.googleusercontent.com/abc=w544-h544-l90-rj"]
			)

			const rows = await getCuratorLeaderboard(env, SCAN)
			const byKey = new Map(rows.map((r) => [r.keyId, r]))
			const size = config.avatar.artworkSize

			expect(byKey.get(songCurator.keyId)?.avatarUrl).toBe(
				`https://yt3.googleusercontent.com/abc=w${size}-h${size}-l90-rj`
			)
			expect(byKey.get(artlessCurator.keyId)?.avatarUrl).toBeNull()
			expect(rows).toHaveLength(new Set(rows.map((r) => r.keyId)).size)
		})
	})

	describe("credit", () => {
		let videoSeq = 0
		const video = () => `crd${String(++videoSeq).padStart(8, "0")}`

		async function unconfirmed(submitterId: number, score: number): Promise<number> {
			const id = await insertBareLyric(submitterId, video(), score, 1)
			await upvote(id, listener, now())
			return id
		}

		async function sealed(submitterId: number, score: number): Promise<number> {
			const id = await unconfirmed(submitterId, score)
			await pool.query("UPDATE lyrics SET committee_approved_at = $1 WHERE id = $2", [now(), id])
			return id
		}

		async function confirmedByStanding(submitterId: number, score: number): Promise<number> {
			const id = await insertBareLyric(submitterId, video(), score, 1)
			const standing = await seedUser({ standing: true })
			await upvote(id, standing.id, now())
			await pool.query("UPDATE lyrics SET standing_up = 1 WHERE id = $1", [id])
			return id
		}

		async function scoreOf(keyId: string): Promise<number | undefined> {
			return (await getCuratorLeaderboard(env, SCAN)).find((r) => r.keyId === keyId)?.score
		}

		it("caps a curator's unconfirmed positive credit", async () => {
			const curator = await seedUser({ keyId: "c".repeat(64) })
			for (let i = 0; i < 3; i++) await unconfirmed(curator.id, 0.8)

			expect(await scoreOf(curator.keyId)).toBeCloseTo(config.board.unprovenCap)
		})

		it("gives full credit to sealed, standing-confirmed and earlier-confirmed lyrics", async () => {
			const curator = await seedUser({ keyId: "c".repeat(64) })
			await sealed(curator.id, 0.9)
			await confirmedByStanding(curator.id, 0.9)
			await insertLyric(curator.id, video(), 0.9, 1)
			await unconfirmed(curator.id, 0.9)
			await unconfirmed(curator.id, 0.9)

			expect(await scoreOf(curator.keyId)).toBeCloseTo(2.7 + config.board.unprovenCap)
		})

		it("never caps negative credit", async () => {
			const curator = await seedUser({ keyId: "c".repeat(64) })
			await insertBareLyric(curator.id, video(), -0.9, 0)
			await insertBareLyric(curator.id, video(), -0.9, 0)
			await unconfirmed(curator.id, 0.5)

			expect(await scoreOf(curator.keyId)).toBeCloseTo(-1.3)
		})

		it("breaks score ties by confirmed credit, then by earliest account after launch", async () => {
			const launch = config.board.creditFrom
			const from = now() - 10 * 86400
			Object.assign(config.board, { creditFrom: from })
			try {
				const confirmed = await seedUser({ keyId: "b".repeat(64) })
				const confirmedLyric = await insertBareLyric(confirmed.id, video(), 1, 1)
				await upvote(confirmedLyric, listener, from - 86400)
				const capped = await seedUser({ keyId: "a".repeat(64) })
				await unconfirmed(capped.id, 0.75)
				await unconfirmed(capped.id, 0.75)

				const older = await seedUser({ keyId: "f".repeat(64) })
				const firstNew = await seedUser({ keyId: "e".repeat(64), createdAt: from + 10 })
				const secondNew = await seedUser({ keyId: "d".repeat(64), createdAt: from + 20 })
				for (const curator of [older, firstNew, secondNew]) await sealed(curator.id, 0.5)

				const board = await getCuratorLeaderboard(env, SCAN)
				expect(board.map((r) => r.keyId)).toEqual(
					[confirmed, capped, older, firstNew, secondNew].map((c) => c.keyId)
				)
			} finally {
				Object.assign(config.board, { creditFrom: launch })
			}
		})

		it("keeps every curator's credit at launch when each lyric was upvoted earlier", async () => {
			const curators = await seedPopulation()
			for (const curator of curators.slice(0, 3)) {
				const extra = await insertLyric(curator.id, video(), 0.5, 2)
				await upvote(extra, (await seedUser()).id, now())
			}

			const real = (await getCuratorLeaderboard(env, SCAN)).filter((r) => !r.community)
			expect(real.map((r) => r.keyId)).toEqual(curators.map((c) => c.keyId))
			expect(real.map((r) => r.score)).toEqual(
				curators.map((_, i) => (TOTAL - i) * 100 + (i < 3 ? 0.5 : 0))
			)
		})
	})

	describe("sole confirmer notice", () => {
		const fetchSpy = vi.fn()

		beforeEach(() => {
			vi.stubEnv("NTFY_TOPIC_URL", "https://ntfy.sh/x")
			fetchSpy.mockReset().mockResolvedValue(new Response("ok", { status: 200 }))
			vi.stubGlobal("fetch", fetchSpy)
		})

		afterEach(() => {
			vi.unstubAllGlobals()
			vi.unstubAllEnvs()
		})

		it("sends one notice for a standing key that alone confirms many curators", async () => {
			const confirmer = await seedUser({ keyId: "9".repeat(64), standing: true })
			for (let i = 0; i < config.board.soleProofAlert; i++) {
				const curator = await seedUser()
				const id = await insertBareLyric(curator.id, `sole${String(i).padStart(7, "0")}`, 0.6, 1)
				await upvote(id, confirmer.id, now())
				await pool.query("UPDATE lyrics SET standing_up = 1 WHERE id = $1", [id])
			}
			const cached = { ...env, CACHE: makeMemoryCache() } as unknown as Env

			const first = await checkSoleConfirmers(cached)
			const second = await checkSoleConfirmers(cached)

			expect(first.keys).toEqual([
				{ keyId: confirmer.keyId, curators: config.board.soleProofAlert },
			])
			expect(first.notified).toBe(true)
			expect(second.notified).toBe(false)
			expect(fetchSpy).toHaveBeenCalledTimes(1)
			expect(String(fetchSpy.mock.calls[0][1].body)).toContain(confirmer.keyId.slice(0, 12))
		})
	})

	describe("regressions", () => {
		it("regression: tier bands use the full filtered population, not the truncated page", async () => {
			await seedPopulation()
			const full = await getCuratorLeaderboard(env, SCAN)
			const page = await getCuratorLeaderboard(env, 5)

			expect(page).toHaveLength(5)
			expect(page.map((r) => r.tier)).toEqual(full.slice(0, 5).map((r) => r.tier))
			// A page-tail curator keeps its full-population band, not one recomputed over 5 rows.
			expect(page[4].tier).toBe(full[4].tier)
		})
	})

	describe("getXpForUsers", () => {
		it("returns a map of summed deltas keyed by user id", async () => {
			const curators = await seedPopulation()
			const map = await getXpForUsers(env, [curators[0].id, curators[3].id, curators[1].id])

			expect(map.get(curators[0].id)).toBe(4500)
			expect(map.get(curators[3].id)).toBe(200)
			expect(map.has(curators[1].id)).toBe(false)
		})

		it("returns an empty map for empty input without a query", async () => {
			expect(await getXpForUsers(env, [])).toEqual(new Map())
		})
	})
})
