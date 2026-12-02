import { readFileSync } from "node:fs"
import { config } from "@/config"
import { AVATAR_PRESETS } from "@/db/avatar-presets"
import { getCuratorTierMap } from "@/db/leaderboard"
import { D1Compat } from "@/infra/database"
import { wipeCouncilTables } from "@/test/integration-harness"
import type { Env } from "@/types"
import { levelForXp } from "@/utils/xp"
import pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { buildSealMarks, resolveActors } from "./marks"

const { Pool } = pg

const shouldRun = process.env.RUN_INTEGRATION === "1"
const describeIntegration = shouldRun ? describe : describe.skip

const kid = (n: number): string => n.toString(16).padStart(64, "0")

describeIntegration("seal marks (integration)", () => {
	const url = process.env.INTEGRATION_DATABASE_URL ?? process.env.DATABASE_URL
	let pool: pg.Pool
	let env: Env
	let userSeq = 0

	const store = new Map<string, string>()
	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
		(await pool.query(sql, params)).rows[0] as T

	beforeAll(async () => {
		if (!url) throw new Error("INTEGRATION_DATABASE_URL or DATABASE_URL is required")
		pool = new Pool({ connectionString: url })
		const schema = readFileSync(new URL("../../schema.sql", import.meta.url), "utf-8")
		await pool.query(schema)
		const cache = {
			async get(key: string) {
				return store.get(key) ?? null
			},
			async put(key: string, value: string) {
				store.set(key, value)
			},
			async bumpVersion() {
				return 1
			},
			async sAdd() {},
			async delete(key: string) {
				store.delete(key)
			},
		}
		env = { DB: new D1Compat(pool), CACHE: cache } as unknown as Env
	})

	afterAll(async () => {
		await pool.end()
	})

	async function wipe() {
		store.clear()
		await pool.query("DELETE FROM boosts")
		await pool.query("DELETE FROM badge_awards")
		await pool.query("DELETE FROM committee_members")
		await pool.query("DELETE FROM contribution_events")
		await pool.query("DELETE FROM votes")
		await pool.query("DELETE FROM reports")
		await pool.query("DELETE FROM lyrics")
		await pool.query("DELETE FROM discord_links")
		await wipeCouncilTables(pool)
		await pool.query("DELETE FROM users")
		await pool.query("DELETE FROM public_keys")
	}

	async function insertUser(
		keyId: string,
		nickname: string | null,
		reputation = 1.0
	): Promise<number> {
		const row = await one<{ id: number }>(
			"INSERT INTO users (key_id, nickname, reputation, created_at) VALUES ($1, $2, $3, 1700000000) RETURNING id",
			[keyId, nickname, reputation]
		)
		return row.id
	}

	function newUser(nickname: string | null): Promise<number> {
		userSeq++
		return insertUser(kid(userSeq), nickname)
	}

	async function insertLyric(
		submitterId: number,
		videoId: string,
		effectiveScore: number
	): Promise<number> {
		const row = await one<{ id: number }>(
			`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics, format, sync_type, submitter_id, effective_score, upvotes, downvotes, vote_count)
			 VALUES ($1, 'Song', 'Artist', 180, 'song', 'artist', 'gz', 'lrc', 'linesync', $2, $3, 1, 0, 1) RETURNING id`,
			[videoId, submitterId, effectiveScore]
		)
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, created_at, first_cast_at) VALUES ($1, $2, 1, $3, $3)",
			[row.id, listener, config.board.creditFrom - 86400]
		)
		return row.id
	}

	async function approve(lyricsId: number, boosterId: number, at: number): Promise<void> {
		await pool.query(
			"UPDATE lyrics SET committee_approved_at = $1, committee_approved_by = $2 WHERE id = $3",
			[at, boosterId, lyricsId]
		)
	}

	let listener: number

	beforeEach(async () => {
		await wipe()
		listener = await insertUser(kid(9999), null)
	})

	it("builds a single seal mark for an approved lyric and none for an unapproved one", async () => {
		const boosterKeyId = kid(1000)
		const booster = await insertUser(boosterKeyId, "Council Cat")
		await insertLyric(booster, "vidBooster", 1000)

		const submitter = await newUser(null)
		const approvedId = await insertLyric(submitter, "vidApproved", 1)
		const unapprovedId = await insertLyric(submitter, "vidPlain", 1)
		await approve(approvedId, booster, 1700000000)

		const marks = await buildSealMarks(env, [
			{ id: approvedId, committee_approved_at: 1700000000, committee_approved_by: booster },
			{ id: unapprovedId, committee_approved_at: null, committee_approved_by: null },
		])

		const seal = marks.get(approvedId)
		expect(seal).toHaveLength(1)
		expect(seal?.[0]).toMatchObject({
			type: "seal",
			label: config.gamification.seal.label,
			icon: "/badges/committee/image.svg",
			at: 1700000000,
		})
		expect(seal?.[0].by).toEqual({
			keyId: boosterKeyId,
			displayName: "Council Cat",
			tier: "legendary",
			level: 1,
			levelProgress: 0,
			badgeCount: 0,
			topBadge: null,
			featured: [],
			avatarUrl: null,
		})
		expect(marks.has(unapprovedId)).toBe(false)
	})

	it("evicts a corrupt tier-map cache entry instead of throwing", async () => {
		store.set("curator:tier-map", "{ not valid json")
		const map = await getCuratorTierMap(env)
		expect(map).toBeInstanceOf(Map)
		expect(store.get("curator:tier-map")).not.toBe("{ not valid json")
	})

	it("resolves the booster display name from a pet name when there is no nickname", async () => {
		const boosterKeyId = kid(2000)
		const booster = await insertUser(boosterKeyId, null)
		await insertLyric(booster, "vidBooster2", 1000)

		const submitter = await newUser(null)
		const approvedId = await insertLyric(submitter, "vidApproved2", 1)
		await approve(approvedId, booster, 1699999999)

		const actors = await resolveActors(env, [booster])
		expect(actors.get(booster)?.keyId).toBe(boosterKeyId)
		expect(actors.get(booster)?.displayName).not.toBe("")
		expect(actors.get(booster)?.tier).toBe("legendary")
		expect(actors.get(booster)?.level).toBe(1)
		expect(actors.get(booster)?.badgeCount).toBe(0)
		expect(actors.get(booster)?.topBadge).toBeNull()
	})

	it("enriches an actor with level, badge count and top badge from ledger and awards", async () => {
		const actorKeyId = kid(2500)
		const actor = await insertUser(actorKeyId, "Badge Bard")
		await insertLyric(actor, "vidActor", 1)
		await pool.query(
			"INSERT INTO contribution_events (user_id, delta, kind, ref_type, ref_id) VALUES ($1, 60, 'seed', 'test', 1)",
			[actor]
		)
		await pool.query(
			"INSERT INTO badge_awards (user_id, badge_key, tier) VALUES ($1, 'verified-contributor', 2), ($1, 'community', NULL)",
			[actor]
		)

		const actors = await resolveActors(env, [actor])
		const resolved = actors.get(actor)

		expect(resolved?.level).toBe(levelForXp(60, config.gamification.xp.levelThresholds).level)
		expect(resolved?.badgeCount).toBe(2)
		expect(resolved?.topBadge).toEqual({
			key: "verified-contributor",
			name: "Verified Contributor",
			tier: 2,
		})
	})

	it("batches over many approved rows sharing one booster (no N+1)", async () => {
		const boosterKeyId = kid(3000)
		const booster = await insertUser(boosterKeyId, "Council Cat")
		await insertLyric(booster, "vidBooster3", 1000)

		const submitter = await newUser(null)
		const rows: { id: number; committee_approved_at: number; committee_approved_by: number }[] = []
		for (let i = 0; i < 5; i++) {
			const id = await insertLyric(submitter, `vidBatch${i}`, 1)
			await approve(id, booster, 1700000000 + i)
			rows.push({ id, committee_approved_at: 1700000000 + i, committee_approved_by: booster })
		}

		const marks = await buildSealMarks(env, rows)
		expect(marks.size).toBe(5)
		for (const r of rows) {
			const seal = marks.get(r.id)
			expect(seal).toHaveLength(1)
			expect(seal?.[0].at).toBe(r.committee_approved_at)
			expect(seal?.[0].by).toEqual({
				keyId: boosterKeyId,
				displayName: "Council Cat",
				tier: "legendary",
				level: 1,
				levelProgress: 0,
				badgeCount: 0,
				topBadge: null,
				featured: [],
				avatarUrl: null,
			})
		}
	})

	describe("avatarUrl", () => {
		it("resolves a preset pick, a discord pick and no pick in one batch", async () => {
			const preset = AVATAR_PRESETS[0]
			const presetUser = await newUser("Preset Pat")
			const discordUser = await newUser("Discord Dee")
			const plainUser = await newUser("Plain Pim")
			await pool.query("UPDATE users SET avatar_type = 'preset', avatar_ref = $1 WHERE id = $2", [
				preset.id,
				presetUser,
			])
			await pool.query(
				"UPDATE users SET avatar_type = 'discord', avatar_ref = '99887766' WHERE id = $1",
				[discordUser]
			)
			const discordKey = (
				await one<{ key_id: string }>("SELECT key_id FROM users WHERE id = $1", [discordUser])
			).key_id
			await pool.query(
				"INSERT INTO discord_links (discord_id, key_id, discord_avatar) VALUES ('99887766', $1, 'a_anim')",
				[discordKey]
			)

			const actors = await resolveActors(env, [presetUser, discordUser, plainUser])

			expect(actors.get(presetUser)?.avatarUrl).toBe(config.avatar.cdnBase + preset.file)
			expect(actors.get(discordUser)?.avatarUrl).toBe(
				"https://cdn.discordapp.com/avatars/99887766/a_anim.gif?size=128"
			)
			expect(actors.get(plainUser)?.avatarUrl).toBeNull()
		})

		it("falls back to null for a discord pick whose account was unlinked", async () => {
			const user = await newUser("Gone Gus")
			await pool.query(
				"UPDATE users SET avatar_type = 'discord', avatar_ref = '99887766' WHERE id = $1",
				[user]
			)
			const actors = await resolveActors(env, [user])
			expect(actors.get(user)?.avatarUrl).toBeNull()
		})

		it("resolves a song pick to its cover and null when the song has no cover", async () => {
			await pool.query("DELETE FROM song_artwork")
			const songUser = await newUser("Song Sam")
			const artlessUser = await newUser("Artless Ari")
			await pool.query(
				"UPDATE users SET avatar_type = 'song', avatar_ref = 'dQw4w9WgXcQ' WHERE id = $1",
				[songUser]
			)
			await pool.query(
				"UPDATE users SET avatar_type = 'song', avatar_ref = 'kJQP7kiw5Fk' WHERE id = $1",
				[artlessUser]
			)
			await pool.query(
				"INSERT INTO song_artwork (video_id, artwork_url, checked_at) VALUES ('dQw4w9WgXcQ', $1, 0)",
				["https://yt3.googleusercontent.com/abc=w544-h544-l90-rj"]
			)

			const actors = await resolveActors(env, [songUser, artlessUser])
			const size = config.avatar.artworkSize

			expect(actors.get(songUser)?.avatarUrl).toBe(
				`https://yt3.googleusercontent.com/abc=w${size}-h${size}-l90-rj`
			)
			expect(actors.get(artlessUser)?.avatarUrl).toBeNull()
		})
	})
})

describe("buildSealMarks fast path (no approvals)", () => {
	it("issues zero DB queries when no row is fully approved", async () => {
		let queries = 0
		const db = {
			prepare() {
				return {
					bind() {
						return this
					},
					async all() {
						queries++
						return { results: [] }
					},
					async first() {
						queries++
						return null
					},
					async run() {
						queries++
					},
				}
			},
		}
		const env = {
			DB: db,
			CACHE: {
				async get() {
					return null
				},
				async put() {},
				async bumpVersion() {
					return 1
				},
				async sAdd() {},
				async delete() {},
			},
		} as unknown as Env

		const result = await buildSealMarks(env, [
			{ id: 1, committee_approved_at: null, committee_approved_by: null },
			{ id: 2, committee_approved_at: 1700000000, committee_approved_by: null },
			{ id: 3, committee_approved_at: null, committee_approved_by: 9 },
		])

		expect(result.size).toBe(0)
		expect(queries).toBe(0)
	})
})
