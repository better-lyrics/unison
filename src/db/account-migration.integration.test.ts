import { readFileSync } from "node:fs"
import { D1Compat } from "@/infra/database"
import { wipeCouncilTables } from "@/test/integration-harness"
import type { Env } from "@/types"
import pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
	computeMigrationPlan,
	createPreviewAudit,
	getAudit,
	markAuditFailed,
	restoreFromSnapshot,
	runMigration,
} from "./account-migration"
import { ensureBaseRevision } from "./lyric-revisions"
import { updateReputations } from "./reputation"

const { Pool } = pg

const shouldRun = process.env.RUN_INTEGRATION === "1"
const describeIntegration = shouldRun ? describe : describe.skip

const OLD_KEY = `${"a".repeat(58)}oldkey`
const NEW_KEY = `${"b".repeat(58)}newkey`

describeIntegration("account migration (integration)", () => {
	const url = process.env.INTEGRATION_DATABASE_URL ?? process.env.DATABASE_URL
	let pool: pg.Pool
	let env: Env

	const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
		(await pool.query(sql, params)).rows[0] as T
	const num = async (sql: string, params: unknown[] = []): Promise<number> =>
		Number((await pool.query(sql, params)).rows[0].n)

	beforeAll(async () => {
		if (!url) throw new Error("INTEGRATION_DATABASE_URL or DATABASE_URL is required")
		pool = new Pool({ connectionString: url })
		const schema = readFileSync(new URL("../../schema.sql", import.meta.url), "utf-8")
		await pool.query(schema)
		env = { DB: new D1Compat(pool) } as unknown as Env
	})

	afterAll(async () => {
		await pool.end()
	})

	async function wipe() {
		await pool.query("DELETE FROM boosts")
		await pool.query("DELETE FROM rejections")
		await pool.query("DELETE FROM badge_awards")
		await pool.query("DELETE FROM committee_members")
		await pool.query("DELETE FROM contribution_events")
		await pool.query("DELETE FROM migration_requests")
		await pool.query("DELETE FROM request_fulfillments")
		await pool.query("DELETE FROM lyrics_requests")
		await pool.query("DELETE FROM requested_songs")
		await pool.query("DELETE FROM provider_entries")
		await pool.query("DELETE FROM votes")
		await pool.query("DELETE FROM reports")
		await pool.query("DELETE FROM lyrics")
		await pool.query("DELETE FROM discord_links")
		await wipeCouncilTables(pool)
		await pool.query("DELETE FROM exam_session WHERE key_id = $1", ["c".repeat(64)])
		await pool.query(
			"UPDATE users SET vote_strike_id = NULL, ban_cohort_id = NULL WHERE vote_strike_id IS NOT NULL OR ban_cohort_id IS NOT NULL"
		)
		await pool.query("DELETE FROM vote_strike_holds")
		await pool.query("DELETE FROM vote_strikes")
		await pool.query("DELETE FROM users")
		await pool.query("DELETE FROM public_keys")
	}

	async function insertLyric(submitterId: number, videoId: string): Promise<number> {
		const row = await one<{ id: number }>(
			`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics, format, sync_type, submitter_id)
			 VALUES ($1, 'Song', 'Artist', 180, 'song', 'artist', 'gz', 'lrc', 'linesync', $2) RETURNING id`,
			[videoId, submitterId]
		)
		return row.id
	}

	beforeEach(wipe)

	it("merges the new user into the survivor and preserves totals", async () => {
		const OTHER_KEY = `${"c".repeat(58)}other0`
		await pool.query(
			"INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y'), ($3, 'z')",
			[OLD_KEY, NEW_KEY, OTHER_KEY]
		)
		const oldUser = await one<{ id: number }>(
			"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
			[OLD_KEY]
		)
		const newUser = await one<{ id: number }>(
			"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
			[NEW_KEY]
		)
		const otherUser = await one<{ id: number }>(
			"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
			[OTHER_KEY]
		)

		// old user submitted L1; new user submitted L2 and L3; a third party submitted L4
		const l1 = await insertLyric(oldUser.id, "vidL1")
		const l2 = await insertLyric(newUser.id, "vidL2")
		const l3 = await insertLyric(newUser.id, "vidL3")
		const l4 = await insertLyric(otherUser.id, "vidL4")

		// both voted on L1 (collision); new also voted on L2/L3 (self) and L4 (not self)
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,1,0)",
			[l1, oldUser.id]
		)
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,-1,0)",
			[l1, newUser.id]
		)
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,1,1)",
			[l2, newUser.id]
		)
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,1,0)",
			[l3, newUser.id]
		)
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,1,0)",
			[l4, newUser.id]
		)

		// both reported L1 (collision)
		await pool.query(
			"INSERT INTO reports (lyrics_id, user_id, reason) VALUES ($1,$2,'spam'),($3,$4,'other')",
			[l1, oldUser.id, l1, newUser.id]
		)

		// a fulfillment credited to the new user
		await pool.query(
			"INSERT INTO request_fulfillments (video_id, lyrics_id, submitter_id, demand_snapshot, request_count_snapshot) VALUES ($1,$2,$3,1.0,1)",
			["vidL2", l2, newUser.id]
		)

		// extension requests: both keys requested vidR (collision), new also requested vidR2
		await pool.query(
			"INSERT INTO requested_songs (video_id, song, artist) VALUES ('vidR','s','a'),('vidR2','s','a')"
		)
		await pool.query(
			"INSERT INTO lyrics_requests (video_id, requester_id, requester_type) VALUES ('vidR',$1,'extension'),('vidR',$2,'extension'),('vidR2',$2,'extension')",
			[OLD_KEY, NEW_KEY]
		)

		// discord link on the old key only
		await pool.query(
			"INSERT INTO discord_links (discord_id, key_id, discord_username) VALUES ('disc-1', $1, 'alice')",
			[OLD_KEY]
		)

		const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
		if ("error" in plan) throw new Error(plan.error)
		// counts describe the old identity's carried history (L1 submission, 1 vote, 1 report)
		expect(plan.counts).toEqual({
			submissions: 1,
			votes: 1,
			reports: 1,
			fulfillments: 0,
			collisions: 3, // 1 vote + 1 report + 1 request
		})

		const auditId = await createPreviewAudit(env, {
			sessionId: "sess-1",
			discordId: "disc-1",
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			counts: plan.counts,
		})
		const result = await runMigration(env, {
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			migrationId: auditId,
		})
		if ("error" in result) throw new Error(result.error)

		expect(result.moved).toEqual({
			submissions: 1,
			votes: 1,
			reports: 1,
			fulfillments: 0,
			collisionsDropped: 3,
		})

		// invariants (mirrors scripts/local/migrate-account.cjs)
		expect(
			await num("SELECT count(*)::int n FROM lyrics WHERE submitter_id = $1", [oldUser.id])
		).toBe(3)
		expect(await num("SELECT count(*)::int n FROM votes WHERE user_id = $1", [oldUser.id])).toBe(4) // 1+4-1
		expect(await num("SELECT count(*)::int n FROM reports WHERE user_id = $1", [oldUser.id])).toBe(
			1
		) // 1+1-1
		expect(await num("SELECT count(*)::int n FROM users WHERE key_id = $1", [OLD_KEY])).toBe(0)
		expect(await num("SELECT count(*)::int n FROM users WHERE key_id = $1", [NEW_KEY])).toBe(1)
		expect(await num("SELECT count(*)::int n FROM users WHERE id = $1", [newUser.id])).toBe(0)
		const survivor = await one<{ key_id: string; vote_count: number }>(
			"SELECT key_id, vote_count FROM users WHERE id = $1",
			[oldUser.id]
		)
		expect(survivor.key_id).toBe(NEW_KEY)
		expect(survivor.vote_count).toBe(4)
		// is_self_vote recomputed from the merged submitter/voter relationship:
		// L1/L2/L3 are the survivor's own submissions (self), L4 is the third party's (not self)
		expect(
			await num("SELECT count(*)::int n FROM votes WHERE user_id = $1 AND is_self_vote = 1", [
				oldUser.id,
			])
		).toBe(3)
		expect(
			await num("SELECT count(*)::int n FROM votes WHERE user_id = $1 AND is_self_vote = 0", [
				oldUser.id,
			])
		).toBe(1)
		// discord link followed to the new key
		expect(
			await num("SELECT count(*)::int n FROM discord_links WHERE key_id = $1", [NEW_KEY])
		).toBe(1)
		// extension requests deduped and relabelled
		expect(
			await num("SELECT count(*)::int n FROM lyrics_requests WHERE requester_id = $1", [NEW_KEY])
		).toBe(2)
		expect(
			await num("SELECT count(*)::int n FROM lyrics_requests WHERE requester_id = $1", [OLD_KEY])
		).toBe(0)
	})

	describe("reputation", () => {
		it("derives the survivor's reputation from the merged history", async () => {
			const OTHER_KEY = `${"c".repeat(58)}other1`
			await pool.query(
				"INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y'), ($3, 'z')",
				[OLD_KEY, NEW_KEY, OTHER_KEY]
			)
			const oldUser = await one<{ id: number }>(
				"INSERT INTO users (key_id, reputation) VALUES ($1, 2.0) RETURNING id",
				[OLD_KEY]
			)
			const newUser = await one<{ id: number }>(
				"INSERT INTO users (key_id, reputation) VALUES ($1, 2.0) RETURNING id",
				[NEW_KEY]
			)
			const other = await one<{ id: number }>(
				"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
				[OTHER_KEY]
			)
			const a = await insertLyric(other.id, "vidRepA")
			const b = await insertLyric(other.id, "vidRepB")
			await pool.query(
				"UPDATE lyrics SET effective_score = 0.9, vote_count = 3, committee_approved_at = 1 WHERE id IN ($1, $2)",
				[a, b]
			)
			await pool.query(
				"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,1,0), ($3,$4,1,0)",
				[a, oldUser.id, b, newUser.id]
			)

			const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
			if ("error" in plan) throw new Error(plan.error)
			const auditId = await createPreviewAudit(env, {
				sessionId: "sess-rep",
				discordId: "disc-rep",
				oldKey: OLD_KEY,
				newKey: NEW_KEY,
				counts: plan.counts,
			})
			const result = await runMigration(env, {
				oldKey: OLD_KEY,
				newKey: NEW_KEY,
				migrationId: auditId,
			})
			if ("error" in result) throw new Error(result.error)

			const rep = await one<{ reputation: number }>("SELECT reputation FROM users WHERE id = $1", [
				oldUser.id,
			])
			expect(Number(rep.reputation)).toBeCloseTo(1.2)
		})

		it("carries a penalty from the merged identity instead of laundering it", async () => {
			await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y')", [
				OLD_KEY,
				NEW_KEY,
			])
			const oldUser = await one<{ id: number }>(
				"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
				[OLD_KEY]
			)
			const newUser = await one<{ id: number }>(
				"INSERT INTO users (key_id, reputation) VALUES ($1, 0.8) RETURNING id",
				[NEW_KEY]
			)
			const removed = await insertLyric(newUser.id, "vidRepPenalty")
			await pool.query("UPDATE lyrics SET reputation_penalized = TRUE WHERE id = $1", [removed])
			await pool.query(
				"INSERT INTO contribution_events (user_id, delta, kind, ref_type, ref_id) VALUES ($1, -30, 'penalized', 'lyric', $2)",
				[newUser.id, removed]
			)

			const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
			if ("error" in plan) throw new Error(plan.error)
			const auditId = await createPreviewAudit(env, {
				sessionId: "sess-rep-penalty",
				discordId: "disc-rep-penalty",
				oldKey: OLD_KEY,
				newKey: NEW_KEY,
				counts: plan.counts,
			})
			const result = await runMigration(env, {
				oldKey: OLD_KEY,
				newKey: NEW_KEY,
				migrationId: auditId,
			})
			if ("error" in result) throw new Error(result.error)

			const rep = await one<{ reputation: number }>("SELECT reputation FROM users WHERE id = $1", [
				oldUser.id,
			])
			expect(Number(rep.reputation)).toBeCloseTo(0.8)
		})
	})

	it("restores the exact pre-image after a committed migration", async () => {
		await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y')", [
			OLD_KEY,
			NEW_KEY,
		])
		const oldUser = await one<{ id: number }>(
			"INSERT INTO users (key_id, reputation) VALUES ($1, 1.3) RETURNING id",
			[OLD_KEY]
		)
		const newUser = await one<{ id: number }>(
			"INSERT INTO users (key_id, reputation) VALUES ($1, 0.9) RETURNING id",
			[NEW_KEY]
		)
		const l1 = await insertLyric(oldUser.id, "vidL1")
		const l2 = await insertLyric(newUser.id, "vidL2")
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,1,0)",
			[l1, oldUser.id]
		)
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,-1,0)",
			[l1, newUser.id]
		)
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,1,1)",
			[l2, newUser.id]
		)
		await pool.query(
			"INSERT INTO discord_links (discord_id, key_id, discord_username) VALUES ('disc-1', $1, 'alice')",
			[OLD_KEY]
		)

		const before = {
			usersOld: await num("SELECT count(*)::int n FROM users WHERE key_id = $1", [OLD_KEY]),
			usersNew: await num("SELECT count(*)::int n FROM users WHERE key_id = $1", [NEW_KEY]),
			oldVotes: await num("SELECT count(*)::int n FROM votes WHERE user_id = $1", [oldUser.id]),
			newVotes: await num("SELECT count(*)::int n FROM votes WHERE user_id = $1", [newUser.id]),
			l2Submitter: (
				await one<{ submitter_id: number }>("SELECT submitter_id FROM lyrics WHERE id = $1", [l2])
			).submitter_id,
			newRep: (
				await one<{ reputation: number }>("SELECT reputation FROM users WHERE id = $1", [
					newUser.id,
				])
			).reputation,
		}

		const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
		if ("error" in plan) throw new Error(plan.error)
		const auditId = await createPreviewAudit(env, {
			sessionId: "sess-2",
			discordId: "disc-1",
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			counts: plan.counts,
		})
		const result = await runMigration(env, {
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			migrationId: auditId,
		})
		if ("error" in result) throw new Error(result.error)

		const audit = await getAudit(env, auditId)
		expect(audit?.status).toBe("committed")
		expect(audit?.snapshot).not.toBeNull()

		const restore = await restoreFromSnapshot(env, auditId)
		expect(restore).toEqual({ restored: true })

		expect(await num("SELECT count(*)::int n FROM users WHERE key_id = $1", [OLD_KEY])).toBe(
			before.usersOld
		)
		expect(await num("SELECT count(*)::int n FROM users WHERE key_id = $1", [NEW_KEY])).toBe(
			before.usersNew
		)
		expect(await num("SELECT count(*)::int n FROM votes WHERE user_id = $1", [oldUser.id])).toBe(
			before.oldVotes
		)
		expect(await num("SELECT count(*)::int n FROM votes WHERE user_id = $1", [newUser.id])).toBe(
			before.newVotes
		)
		expect(
			(await one<{ submitter_id: number }>("SELECT submitter_id FROM lyrics WHERE id = $1", [l2]))
				.submitter_id
		).toBe(before.l2Submitter)
		expect(
			(
				await one<{ reputation: number }>("SELECT reputation FROM users WHERE id = $1", [
					newUser.id,
				])
			).reputation
		).toBe(before.newRep)
		expect(
			await num("SELECT count(*)::int n FROM discord_links WHERE key_id = $1", [OLD_KEY])
		).toBe(1)
		expect(
			await num("SELECT count(*)::int n FROM discord_links WHERE key_id = $1", [NEW_KEY])
		).toBe(0)
	})

	it("applies the new key's nickname when keepNickname is 'new', and restore reverts it", async () => {
		await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y')", [
			OLD_KEY,
			NEW_KEY,
		])
		const oldUser = await one<{ id: number }>(
			"INSERT INTO users (key_id, nickname, nickname_updated_at) VALUES ($1, 'Caplump', 1) RETURNING id",
			[OLD_KEY]
		)
		await pool.query(
			"INSERT INTO users (key_id, nickname, nickname_updated_at) VALUES ($1, 'tropicawhale', 1)",
			[NEW_KEY]
		)

		const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
		if ("error" in plan) throw new Error(plan.error)
		expect(plan.oldNickname).toBe("Caplump")
		expect(plan.newNickname).toBe("tropicawhale")

		const auditId = await createPreviewAudit(env, {
			sessionId: "sess-3",
			discordId: "disc-1",
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			counts: plan.counts,
		})
		const result = await runMigration(env, {
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			keepNickname: "new",
			migrationId: auditId,
		})
		if ("error" in result) throw new Error(result.error)

		const survivor = await one<{ nickname: string }>("SELECT nickname FROM users WHERE id = $1", [
			oldUser.id,
		])
		expect(survivor.nickname).toBe("tropicawhale")

		expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })
		const reverted = await one<{ nickname: string }>("SELECT nickname FROM users WHERE id = $1", [
			oldUser.id,
		])
		expect(reverted.nickname).toBe("Caplump")
		expect(await num("SELECT count(*)::int n FROM users WHERE nickname = 'tropicawhale'", [])).toBe(
			1
		)
	})

	describe("avatars", () => {
		async function migrate(sessionId: string): Promise<number> {
			const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
			if ("error" in plan) throw new Error(plan.error)
			const auditId = await createPreviewAudit(env, {
				sessionId,
				discordId: "disc-1",
				oldKey: OLD_KEY,
				newKey: NEW_KEY,
				counts: plan.counts,
			})
			const result = await runMigration(env, {
				oldKey: OLD_KEY,
				newKey: NEW_KEY,
				migrationId: auditId,
			})
			if ("error" in result) throw new Error(result.error)
			return auditId
		}

		const avatarOf = (id: number) =>
			one<{ avatar_type: string | null; avatar_ref: string | null }>(
				"SELECT avatar_type, avatar_ref FROM users WHERE id = $1",
				[id]
			)

		it("carries the new key's pick when the old key has none, and restore reverts every avatar field", async () => {
			await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y')", [
				OLD_KEY,
				NEW_KEY,
			])
			const oldUser = await one<{ id: number }>(
				"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
				[OLD_KEY]
			)
			const newUser = await one<{ id: number }>(
				"INSERT INTO users (key_id, avatar_type, avatar_ref, avatar_updated_at) VALUES ($1, 'preset', 'alien-cat', 5) RETURNING id",
				[NEW_KEY]
			)
			await pool.query(
				"INSERT INTO discord_links (discord_id, key_id, discord_username, discord_avatar) VALUES ('disc-1', $1, 'alice', 'hash-1')",
				[OLD_KEY]
			)

			const auditId = await migrate("sess-avatar-1")

			expect(await avatarOf(oldUser.id)).toEqual({ avatar_type: "preset", avatar_ref: "alien-cat" })
			const moved = await one<{ key_id: string; discord_avatar: string }>(
				"SELECT key_id, discord_avatar FROM discord_links WHERE discord_id = 'disc-1'"
			)
			expect(moved).toEqual({ key_id: NEW_KEY, discord_avatar: "hash-1" })

			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })
			expect(await avatarOf(oldUser.id)).toEqual({ avatar_type: null, avatar_ref: null })
			expect(await avatarOf(newUser.id)).toEqual({ avatar_type: "preset", avatar_ref: "alien-cat" })
			const restoredLink = await one<{ key_id: string; discord_avatar: string }>(
				"SELECT key_id, discord_avatar FROM discord_links WHERE discord_id = 'disc-1'"
			)
			expect(restoredLink).toEqual({ key_id: OLD_KEY, discord_avatar: "hash-1" })
		})

		it("keeps the old key's pick when both keys have one", async () => {
			await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y')", [
				OLD_KEY,
				NEW_KEY,
			])
			const oldUser = await one<{ id: number }>(
				"INSERT INTO users (key_id, avatar_type, avatar_ref) VALUES ($1, 'preset', 'gamer-cat') RETURNING id",
				[OLD_KEY]
			)
			await pool.query(
				"INSERT INTO users (key_id, avatar_type, avatar_ref) VALUES ($1, 'preset', 'alien-cat')",
				[NEW_KEY]
			)

			await migrate("sess-avatar-2")

			expect(await avatarOf(oldUser.id)).toEqual({ avatar_type: "preset", avatar_ref: "gamer-cat" })
		})
	})

	it("regression: marks the provider entries whose votes moved for a rescore, and again on undo", async () => {
		await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y')", [
			OLD_KEY,
			NEW_KEY,
		])
		await pool.query("INSERT INTO users (key_id) VALUES ($1), ($2)", [OLD_KEY, NEW_KEY])
		const newUser = await one<{ id: number }>("SELECT id FROM users WHERE key_id = $1", [NEW_KEY])
		const entry = await one<{ id: number }>(
			`INSERT INTO provider_entries (video_id, fingerprint, providers, sync_type, line_count)
			VALUES ('Ugr4KKK_SqY', $1, '{}', 'line', 40) RETURNING id`,
			[`blf1:${"c".repeat(64)}`]
		)
		await pool.query(
			"INSERT INTO provider_votes (entry_id, user_id, vote, provider) VALUES ($1, $2, 1, 'lrclib-synced')",
			[entry.id, newUser.id]
		)
		const stale = async () =>
			(
				await one<{ stale: boolean }>(
					"SELECT score_gen <> score_done_gen AS stale FROM provider_entries WHERE id = $1",
					[entry.id]
				)
			).stale

		const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
		if ("error" in plan) throw new Error(plan.error)
		const auditId = await createPreviewAudit(env, {
			sessionId: "sess-provider",
			discordId: "disc-1",
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			counts: plan.counts,
		})
		const result = await runMigration(env, {
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			migrationId: auditId,
		})
		if ("error" in result) throw new Error(result.error)
		expect(result.affectedProviderEntryIds).toEqual([entry.id])
		expect(await stale()).toBe(true)

		await pool.query("UPDATE provider_entries SET score_done_gen = score_gen WHERE id = $1", [
			entry.id,
		])
		const restored = await restoreFromSnapshot(env, auditId)
		if ("error" in restored) throw new Error(restored.error)
		expect(await stale()).toBe(true)
	})

	it("markAuditFailed does not clobber an already-committed audit row", async () => {
		await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y')", [
			OLD_KEY,
			NEW_KEY,
		])
		await pool.query("INSERT INTO users (key_id) VALUES ($1)", [OLD_KEY])

		const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
		if ("error" in plan) throw new Error(plan.error)
		const auditId = await createPreviewAudit(env, {
			sessionId: "sess-fail",
			discordId: "disc-1",
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			counts: plan.counts,
		})
		const result = await runMigration(env, {
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			migrationId: auditId,
		})
		if ("error" in result) throw new Error(result.error)

		await markAuditFailed(env, auditId, "late failure")

		const audit = await getAudit(env, auditId)
		expect(audit?.status).toBe("committed")
		expect(audit?.error).toBeNull()
	})

	it("refuses to restore and preserves interim activity created after commit", async () => {
		await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y')", [
			OLD_KEY,
			NEW_KEY,
		])
		const oldUser = await one<{ id: number }>(
			"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
			[OLD_KEY]
		)
		await pool.query("INSERT INTO users (key_id) VALUES ($1)", [NEW_KEY])
		await insertLyric(oldUser.id, "vidL1")

		const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
		if ("error" in plan) throw new Error(plan.error)
		const auditId = await createPreviewAudit(env, {
			sessionId: "sess-interim",
			discordId: "disc-1",
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			counts: plan.counts,
		})
		const result = await runMigration(env, {
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			migrationId: auditId,
		})
		if ("error" in result) throw new Error(result.error)

		// survivor (now NEW_KEY, id = oldUser.id) casts a vote after commit
		const l2 = await insertLyric(oldUser.id, "vidL2")
		await pool.query(
			"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1,$2,1,1)",
			[l2, oldUser.id]
		)

		expect(await restoreFromSnapshot(env, auditId)).toEqual({ error: "HAS_INTERIM_ACTIVITY" })
		expect(await num("SELECT count(*)::int n FROM votes WHERE lyrics_id = $1", [l2])).toBe(1)
		expect((await getAudit(env, auditId))?.status).toBe("committed")
	})

	async function commitBasicMigration(sessionId: string): Promise<number> {
		await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y')", [
			OLD_KEY,
			NEW_KEY,
		])
		const oldUser = await one<{ id: number }>(
			"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
			[OLD_KEY]
		)
		await pool.query("INSERT INTO users (key_id) VALUES ($1)", [NEW_KEY])
		await insertLyric(oldUser.id, "vidL1")

		const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
		if ("error" in plan) throw new Error(plan.error)
		const auditId = await createPreviewAudit(env, {
			sessionId,
			discordId: "disc-1",
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			counts: plan.counts,
		})
		const result = await runMigration(env, {
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			migrationId: auditId,
		})
		if ("error" in result) throw new Error(result.error)
		return auditId
	}

	async function survivorId(): Promise<number> {
		return (await one<{ id: number }>("SELECT id FROM users WHERE key_id = $1", [NEW_KEY])).id
	}

	it("refuses to restore over an interim lyric submitted after commit", async () => {
		const auditId = await commitBasicMigration("sess-interim-lyric")
		const interim = await insertLyric(await survivorId(), "vidNew")

		expect(await restoreFromSnapshot(env, auditId)).toEqual({ error: "HAS_INTERIM_ACTIVITY" })
		expect(await num("SELECT count(*)::int n FROM lyrics WHERE id = $1", [interim])).toBe(1)
	})

	it("refuses to restore over an interim fulfillment credited after commit", async () => {
		const auditId = await commitBasicMigration("sess-interim-fulfill")
		const id = await survivorId()
		const lyricId = await num("SELECT id::int n FROM lyrics WHERE video_id = 'vidL1'", [])
		await pool.query(
			"INSERT INTO request_fulfillments (video_id, lyrics_id, submitter_id, demand_snapshot, request_count_snapshot) VALUES ($1,$2,$3,1.0,1)",
			["vidL1", lyricId, id]
		)

		expect(await restoreFromSnapshot(env, auditId)).toEqual({ error: "HAS_INTERIM_ACTIVITY" })
		expect(
			await num("SELECT count(*)::int n FROM request_fulfillments WHERE submitter_id = $1", [id])
		).toBe(1)
	})

	it("refuses to restore over an interim extension request made after commit", async () => {
		const auditId = await commitBasicMigration("sess-interim-request")
		await pool.query(
			"INSERT INTO requested_songs (video_id, song, artist) VALUES ('vidReq','s','a')"
		)
		await pool.query(
			"INSERT INTO lyrics_requests (video_id, requester_id, requester_type) VALUES ('vidReq',$1,'extension')",
			[NEW_KEY]
		)

		expect(await restoreFromSnapshot(env, auditId)).toEqual({ error: "HAS_INTERIM_ACTIVITY" })
		expect(
			await num("SELECT count(*)::int n FROM lyrics_requests WHERE requester_id = $1", [NEW_KEY])
		).toBe(1)
	})

	async function seedIdentities(): Promise<{ oldId: number; newId: number }> {
		await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'x'), ($2, 'y')", [
			OLD_KEY,
			NEW_KEY,
		])
		const oldUser = await one<{ id: number }>(
			"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
			[OLD_KEY]
		)
		const newUser = await one<{ id: number }>(
			"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
			[NEW_KEY]
		)
		return { oldId: oldUser.id, newId: newUser.id }
	}

	async function migrate(sessionId: string): Promise<number> {
		const plan = await computeMigrationPlan(env, OLD_KEY, NEW_KEY)
		if ("error" in plan) throw new Error(plan.error)
		const auditId = await createPreviewAudit(env, {
			sessionId,
			discordId: "disc-1",
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			counts: plan.counts,
		})
		const result = await runMigration(env, {
			oldKey: OLD_KEY,
			newKey: NEW_KEY,
			migrationId: auditId,
		})
		if ("error" in result) throw new Error(result.error)
		return auditId
	}

	describe("lyric revisions", () => {
		const revisionOf = (lyricsId: number) =>
			one<{ author_id: number | null; reviewed_by: number | null }>(
				"SELECT author_id, reviewed_by FROM lyric_revisions WHERE lyrics_id = $1 AND rev_no = 1",
				[lyricsId]
			)

		it("regression: merging an identity that authored or reviewed revisions carries them to the survivor", async () => {
			const { oldId, newId } = await seedIdentities()
			const authored = await insertLyric(newId, "vidRevA")
			const reviewed = await insertLyric(oldId, "vidRevB")
			await ensureBaseRevision(env.DB, authored)
			await ensureBaseRevision(env.DB, reviewed)
			await pool.query("UPDATE lyric_revisions SET reviewed_by = $1 WHERE lyrics_id = $2", [
				newId,
				reviewed,
			])

			await migrate("sess-revisions")

			expect(await revisionOf(authored)).toEqual({ author_id: oldId, reviewed_by: null })
			expect(await revisionOf(reviewed)).toEqual({ author_id: oldId, reviewed_by: oldId })
			expect(await num("SELECT count(*)::int n FROM users WHERE id = $1", [newId])).toBe(0)
		})

		it("withdraws a pending suggestion the merge turns into the owner's own", async () => {
			const { oldId, newId } = await seedIdentities()
			const merged = await insertLyric(oldId, "vidRevD")
			await ensureBaseRevision(env.DB, merged)
			await pool.query(
				`INSERT INTO lyric_revisions (lyrics_id, rev_no, author_id, lyrics, format, sync_type, content_hash, status, pending_reason)
				 VALUES ($1, 2, $2, 'gz', 'lrc', 'linesync', 'suggestion', 'pending', 'suggested')`,
				[merged, newId]
			)

			await migrate("sess-revisions-suggestion")

			expect(
				await one(
					"SELECT author_id, status FROM lyric_revisions WHERE lyrics_id = $1 AND rev_no = 2",
					[merged]
				)
			).toEqual({ author_id: oldId, status: "withdrawn" })
		})

		async function seedSuggestion(lyricsId: number, authorId: number, revNo = 2) {
			await pool.query(
				`INSERT INTO lyric_revisions (lyrics_id, rev_no, author_id, lyrics, format, sync_type, content_hash, status, pending_reason)
				 VALUES ($1, $2, $3, 'gz', 'lrc', 'linesync', 'suggestion', 'pending', 'suggested')`,
				[lyricsId, revNo, authorId]
			)
		}

		const statusOf = (lyricsId: number, revNo: number) =>
			one<{ author_id: number; status: string }>(
				"SELECT author_id, status FROM lyric_revisions WHERE lyrics_id = $1 AND rev_no = $2",
				[lyricsId, revNo]
			)

		it("regression: undo puts back a suggestion the merge withdrew", async () => {
			const { oldId, newId } = await seedIdentities()
			const merged = await insertLyric(oldId, "vidRevE")
			await ensureBaseRevision(env.DB, merged)
			await seedSuggestion(merged, newId)

			const auditId = await migrate("sess-revisions-suggestion-undo")
			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })

			expect(await statusOf(merged, 2)).toEqual({ author_id: newId, status: "pending" })
		})

		it("keeps a withdrawn suggestion withdrawn when another revision took the slot", async () => {
			const { oldId, newId } = await seedIdentities()
			const merged = await insertLyric(oldId, "vidRevF")
			await ensureBaseRevision(env.DB, merged)
			await seedSuggestion(merged, newId)

			const auditId = await migrate("sess-revisions-suggestion-taken")
			const stranger = await one<{ id: number }>(
				"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
				["d".repeat(64)]
			)
			await seedSuggestion(merged, stranger.id, 3)
			const withdrawn = await one<{ id: number }>(
				"SELECT id FROM lyric_revisions WHERE lyrics_id = $1 AND rev_no = 2",
				[merged]
			)

			expect(await restoreFromSnapshot(env, auditId)).toEqual({
				restored: true,
				keptWithdrawn: [withdrawn.id],
			})
			expect(await statusOf(merged, 2)).toEqual({ author_id: newId, status: "withdrawn" })
			expect(await statusOf(merged, 3)).toEqual({ author_id: stranger.id, status: "pending" })
		})

		it("does not carry a cohort action onto the survivor, and undo restores both accounts' cases", async () => {
			const { oldId, newId } = await seedIdentities()
			const strike = await one<{ id: number }>(
				`INSERT INTO vote_strikes (submitter_id, kind, key_count, vote_count, repeat, backfill)
				VALUES ($1, 'cohort', 1, 10, FALSE, FALSE) RETURNING id`,
				[oldId]
			)
			const clique = await one<{ id: number }>(
				`INSERT INTO vote_strikes (submitter_id, kind, key_count, vote_count, repeat, backfill)
				VALUES ($1, 'clique', 0, 5, FALSE, FALSE) RETURNING id`,
				[oldId]
			)
			await pool.query(
				`INSERT INTO vote_strike_holds (strike_id, user_id, acted, released, acted_at, released_at)
				VALUES ($1, $3, TRUE, FALSE, 1700000100, NULL), ($2, $3, FALSE, TRUE, NULL, 1700000200)`,
				[strike.id, clique.id, newId]
			)
			const holds = async () =>
				(
					await pool.query(
						`SELECT strike_id, user_id, acted, released, acted_at, released_at
						FROM vote_strike_holds ORDER BY strike_id, user_id`
					)
				).rows

			const auditId = await migrate("sess-holds")
			expect(await holds()).toEqual([
				{
					strike_id: clique.id,
					user_id: oldId,
					acted: false,
					released: true,
					acted_at: null,
					released_at: 1700000200,
				},
			])

			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })
			expect(await holds()).toEqual([
				{
					strike_id: strike.id,
					user_id: newId,
					acted: true,
					released: false,
					acted_at: 1700000100,
					released_at: null,
				},
				{
					strike_id: clique.id,
					user_id: newId,
					acted: false,
					released: true,
					acted_at: null,
					released_at: 1700000200,
				},
			])
		})

		it("restores revision authorship on undo", async () => {
			const { oldId, newId } = await seedIdentities()
			const authored = await insertLyric(newId, "vidRevA")
			await ensureBaseRevision(env.DB, authored)

			const auditId = await migrate("sess-revisions-undo")
			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })

			expect(await revisionOf(authored)).toEqual({ author_id: newId, reviewed_by: null })
			expect(await num("SELECT count(*)::int n FROM users WHERE id = $1", [oldId])).toBe(1)
		})

		it("refuses to restore over a revision saved after commit", async () => {
			await seedIdentities()
			const auditId = await migrate("sess-revisions-interim")
			const survivor = (
				await one<{ id: number }>("SELECT id FROM users WHERE key_id = $1", [NEW_KEY])
			).id
			const lyric = await insertLyric(survivor, "vidRevC")
			await ensureBaseRevision(env.DB, lyric)
			await pool.query("UPDATE lyrics SET submitter_id = NULL WHERE id = $1", [lyric])

			expect(await restoreFromSnapshot(env, auditId)).toEqual({ error: "HAS_INTERIM_ACTIVITY" })
		})
	})

	describe("notifications", () => {
		const notificationsOf = async (userId: number) =>
			(
				await pool.query(
					"SELECT id, kind, ref_id, actor_id, data FROM notifications WHERE user_id = $1 ORDER BY id",
					[userId]
				)
			).rows
		const settingsOf = (userId: number) =>
			one<{ notifications_seen_at: number; notify_discord: boolean }>(
				"SELECT notifications_seen_at, notify_discord FROM users WHERE id = $1",
				[userId]
			)

		it("merges colliding notifications and the read and Discord settings, and undo restores both accounts", async () => {
			const { oldId, newId } = await seedIdentities()
			await pool.query(
				"UPDATE users SET notifications_seen_at = 1500, notify_discord = FALSE WHERE id = $1",
				[oldId]
			)
			await pool.query(
				"UPDATE users SET notifications_seen_at = 2500, notify_discord = TRUE WHERE id = $1",
				[newId]
			)
			await pool.query(
				`INSERT INTO notifications (user_id, kind, ref_id, actor_id, data) VALUES
					($1, 'suggestion_new', 4242, NULL, '{"song":"Old"}'),
					($2, 'suggestion_new', 4242, NULL, '{"song":"New"}'),
					($2, 'suggestion_approved', 77, $1, '{}')`,
				[oldId, newId]
			)
			const oldBefore = await notificationsOf(oldId)
			const newBefore = await notificationsOf(newId)

			const auditId = await migrate("sess-notifications")

			const survivor = await notificationsOf(oldId)
			expect(survivor.map((n) => [n.kind, n.ref_id])).toEqual([["suggestion_new", "4242"]])
			expect(await notificationsOf(newId)).toEqual([])
			expect(await settingsOf(oldId)).toEqual({ notifications_seen_at: 2500, notify_discord: true })

			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })

			expect(await notificationsOf(oldId)).toEqual(oldBefore)
			expect(await notificationsOf(newId)).toEqual(newBefore)
			expect(await settingsOf(oldId)).toEqual({
				notifications_seen_at: 1500,
				notify_discord: false,
			})
			expect(await settingsOf(newId)).toEqual({ notifications_seen_at: 2500, notify_discord: true })
		})

		it("regression: undo keeps notifications, sent DMs and a Discord opt-out from after the migration", async () => {
			const { oldId, newId } = await seedIdentities()
			await pool.query("UPDATE users SET notify_discord = TRUE WHERE id = ANY($1)", [
				[oldId, newId],
			])
			await pool.query(
				`INSERT INTO notifications (user_id, kind, ref_id, actor_id, data) VALUES
					($1, 'suggestion_new', 4242, NULL, '{}'),
					($2, 'suggestion_approved', 77, NULL, '{}')`,
				[oldId, newId]
			)
			const auditId = await migrate("sess-notifications-later")
			await pool.query("UPDATE notifications SET discord_sent_at = 9000 WHERE user_id = $1", [
				oldId,
			])
			await pool.query(
				"INSERT INTO notifications (user_id, kind, ref_id, data) VALUES ($1, 'suggestion_deadline', 4242, '{}')",
				[oldId]
			)
			await pool.query("UPDATE users SET notify_discord = FALSE WHERE id = $1", [oldId])

			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })

			const sent = await pool.query(
				"SELECT user_id, kind, discord_sent_at FROM notifications WHERE user_id = ANY($1) ORDER BY kind",
				[[oldId, newId]]
			)
			expect(sent.rows).toEqual([
				{ user_id: newId, kind: "suggestion_approved", discord_sent_at: 9000 },
				{ user_id: oldId, kind: "suggestion_deadline", discord_sent_at: null },
				{ user_id: oldId, kind: "suggestion_new", discord_sent_at: 9000 },
			])
			expect((await settingsOf(oldId)).notify_discord).toBe(false)
			expect((await settingsOf(newId)).notify_discord).toBe(false)
		})
	})

	describe("committee ownership", () => {
		const committeeRow = (userId: number) =>
			num("SELECT count(*)::int n FROM committee_members WHERE user_id = $1", [userId])
		const boosterOf = (lyricsId: number) =>
			one<{ booster_id: number }>("SELECT booster_id FROM boosts WHERE lyrics_id = $1", [lyricsId])
		const rejecterOf = (lyricsId: number) =>
			one<{ rejected_by: number }>("SELECT rejected_by FROM rejections WHERE lyrics_id = $1", [
				lyricsId,
			])
		const approverOf = (lyricsId: number) =>
			one<{ committee_approved_by: number | null }>(
				"SELECT committee_approved_by FROM lyrics WHERE id = $1",
				[lyricsId]
			)

		async function seedCommitteeActivity(memberId: number, submitterId: number) {
			await pool.query("INSERT INTO committee_members (user_id, added_by) VALUES ($1, 'admin')", [
				memberId,
			])
			const boosted = await insertLyric(submitterId, "vidBoost")
			const rejected = await insertLyric(submitterId, "vidReject")
			await pool.query("INSERT INTO boosts (booster_id, lyrics_id) VALUES ($1, $2)", [
				memberId,
				boosted,
			])
			await pool.query(
				"UPDATE lyrics SET committee_approved_by = $1, committee_approved_at = 100 WHERE id = $2",
				[memberId, boosted]
			)
			await pool.query(
				"INSERT INTO rejections (lyrics_id, rejected_by, rejected_at) VALUES ($1, $2, 100)",
				[rejected, memberId]
			)
			return { boosted, rejected }
		}

		it("regression: merging a new identity that sits on the committee carries its seat and actions to the survivor", async () => {
			const { oldId, newId } = await seedIdentities()
			const { boosted, rejected } = await seedCommitteeActivity(newId, oldId)

			await migrate("sess-committee")

			expect(await committeeRow(oldId)).toBe(1)
			expect(await committeeRow(newId)).toBe(0)
			expect(await boosterOf(boosted)).toEqual({ booster_id: oldId })
			expect(await rejecterOf(rejected)).toEqual({ rejected_by: oldId })
			expect(await approverOf(boosted)).toEqual({ committee_approved_by: oldId })
			expect(await num("SELECT count(*)::int n FROM users WHERE id = $1", [newId])).toBe(0)
		})

		it("keeps the survivor's own seat when both identities sit on the committee", async () => {
			const { oldId, newId } = await seedIdentities()
			await pool.query(
				"INSERT INTO committee_members (user_id, added_at, added_by) VALUES ($1, 50, 'first'), ($2, 90, 'second')",
				[oldId, newId]
			)

			await migrate("sess-committee-both")

			expect(await one("SELECT user_id, added_at, added_by FROM committee_members", [])).toEqual({
				user_id: oldId,
				added_at: 50,
				added_by: "first",
			})
		})

		it("restores the seat and every committee action to the new identity on undo", async () => {
			const { oldId, newId } = await seedIdentities()
			const { boosted, rejected } = await seedCommitteeActivity(newId, oldId)

			const auditId = await migrate("sess-committee-undo")
			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })

			expect(await committeeRow(newId)).toBe(1)
			expect(await committeeRow(oldId)).toBe(0)
			expect(await boosterOf(boosted)).toEqual({ booster_id: newId })
			expect(await rejecterOf(rejected)).toEqual({ rejected_by: newId })
			expect(await approverOf(boosted)).toEqual({ committee_approved_by: newId })
		})

		it("refuses to restore over a boost made after commit", async () => {
			const { oldId, newId } = await seedIdentities()
			await pool.query("INSERT INTO committee_members (user_id) VALUES ($1)", [newId])
			const auditId = await migrate("sess-committee-interim")
			const lyric = await insertLyric(oldId, "vidLateBoost")
			await pool.query("INSERT INTO boosts (booster_id, lyrics_id) VALUES ($1, $2)", [oldId, lyric])

			expect(await restoreFromSnapshot(env, auditId)).toEqual({ error: "HAS_INTERIM_ACTIVITY" })
			expect(await boosterOf(lyric)).toEqual({ booster_id: oldId })
		})
	})

	describe("council dashboard ownership", () => {
		async function seedExamSession(keyId: string): Promise<number> {
			const row = await one<{ id: string }>(
				"INSERT INTO exam_session (key_id, seed, expires_at, state) VALUES ($1, 1, 2000000000, 'pending_review') RETURNING id",
				[keyId]
			)
			return Number(row.id)
		}

		async function seedCouncilActivity(memberId: number, otherId: number) {
			await pool.query(
				"INSERT INTO committee_members (user_id, added_by, is_admin) VALUES ($1, 'admin', TRUE)",
				[memberId]
			)
			const lyric = await insertLyric(otherId, "vidCouncil")
			const acted = await one<{ id: number }>(
				"INSERT INTO council_events (actor_id, kind, source, lyrics_id, ref_id) VALUES ($1, 'reject', 'web', $2, 1) RETURNING id",
				[memberId, lyric]
			)
			const subjected = await one<{ id: number }>(
				"INSERT INTO council_events (actor_id, kind, source, subject_user_id) VALUES ($1, 'member_add', 'admin', $2) RETURNING id",
				[otherId, memberId]
			)
			const bookmark = await one<{ id: number }>(
				"INSERT INTO council_bookmarks (user_id, item_type, item_id) VALUES ($1, 'seal', $2) RETURNING id",
				[memberId, lyric]
			)
			const session = await seedExamSession("c".repeat(64))
			await pool.query(
				"INSERT INTO applicant_opinions (exam_session_id, user_id, stance) VALUES ($1, $2, 'support')",
				[session, memberId]
			)
			await pool.query("UPDATE exam_session SET decided_by_user_id = $1 WHERE id = $2", [
				memberId,
				session,
			])
			return { acted: acted.id, subjected: subjected.id, bookmark: bookmark.id, session }
		}

		const ownerOf = async (ids: Awaited<ReturnType<typeof seedCouncilActivity>>) => ({
			actor: (
				await one<{ actor_id: number }>("SELECT actor_id FROM council_events WHERE id = $1", [
					ids.acted,
				])
			).actor_id,
			subject: (
				await one<{ subject_user_id: number }>(
					"SELECT subject_user_id FROM council_events WHERE id = $1",
					[ids.subjected]
				)
			).subject_user_id,
			bookmark: (
				await one<{ user_id: number }>("SELECT user_id FROM council_bookmarks WHERE id = $1", [
					ids.bookmark,
				])
			).user_id,
			opinion: (
				await one<{ user_id: number }>(
					"SELECT user_id FROM applicant_opinions WHERE exam_session_id = $1",
					[ids.session]
				)
			).user_id,
			decider: (
				await one<{ decided_by_user_id: number }>(
					"SELECT decided_by_user_id FROM exam_session WHERE id = $1",
					[ids.session]
				)
			).decided_by_user_id,
		})

		it("regression: merging carries council log, bookmarks, opinions, decisions and the admin flag", async () => {
			const { oldId, newId } = await seedIdentities()
			const ids = await seedCouncilActivity(newId, oldId)

			await migrate("sess-council")

			expect(await ownerOf(ids)).toEqual({
				actor: oldId,
				subject: oldId,
				bookmark: oldId,
				opinion: oldId,
				decider: oldId,
			})
			expect(
				await one("SELECT is_admin FROM committee_members WHERE user_id = $1", [oldId])
			).toEqual({ is_admin: true })
		})

		it("keeps the survivor's opinion when both identities weighed in on one applicant", async () => {
			const { oldId, newId } = await seedIdentities()
			const session = await seedExamSession("c".repeat(64))
			await pool.query(
				"INSERT INTO applicant_opinions (exam_session_id, user_id, stance) VALUES ($1, $2, 'object'), ($1, $3, 'support')",
				[session, oldId, newId]
			)

			await migrate("sess-council-opinions")

			const { rows } = await pool.query("SELECT user_id, stance FROM applicant_opinions")
			expect(rows).toEqual([{ user_id: oldId, stance: "object" }])
		})

		it("keeps the admin flag when only the new identity was an admin", async () => {
			const { oldId, newId } = await seedIdentities()
			await pool.query(
				"INSERT INTO committee_members (user_id, is_admin) VALUES ($1, FALSE), ($2, TRUE)",
				[oldId, newId]
			)
			await migrate("sess-council-admin")
			expect(await one("SELECT user_id, is_admin FROM committee_members", [])).toEqual({
				user_id: oldId,
				is_admin: true,
			})
		})

		it("restores every council reference and the admin flag on undo", async () => {
			const { oldId, newId } = await seedIdentities()
			const ids = await seedCouncilActivity(newId, oldId)

			const auditId = await migrate("sess-council-undo")
			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })

			expect(await ownerOf(ids)).toEqual({
				actor: newId,
				subject: newId,
				bookmark: newId,
				opinion: newId,
				decider: newId,
			})
			expect(
				await one("SELECT is_admin FROM committee_members WHERE user_id = $1", [newId])
			).toEqual({ is_admin: true })
		})

		async function seedMetadataProposal(proposerId: number, lyricOwnerId: number) {
			const lyric = await insertLyric(lyricOwnerId, "vidMetadata")
			const row = await one<{ id: number }>(
				`INSERT INTO metadata_proposals
					(video_id, lyrics_id, proposer_id, song, artist, before_song, before_artist)
					VALUES ('vidMetadata', $1, $2, 'New', 'Artist', 'Song', 'Artist') RETURNING id`,
				[lyric, proposerId]
			)
			return row.id
		}

		const votesOn = async (proposalId: number) =>
			(
				await pool.query(
					"SELECT voter_id, approve FROM metadata_votes WHERE proposal_id = $1 ORDER BY voter_id",
					[proposalId]
				)
			).rows

		it("regression: merging carries metadata proposals and votes to the survivor", async () => {
			const { oldId, newId } = await seedIdentities()
			const proposal = await seedMetadataProposal(newId, oldId)
			await pool.query(
				"INSERT INTO metadata_votes (proposal_id, voter_id, approve) VALUES ($1, $2, TRUE)",
				[proposal, newId]
			)

			await migrate("sess-metadata")

			expect(
				await one("SELECT proposer_id FROM metadata_proposals WHERE id = $1", [proposal])
			).toEqual({ proposer_id: oldId })
			expect(await votesOn(proposal)).toEqual([{ voter_id: oldId, approve: true }])
		})

		it("keeps the survivor's vote when both identities voted on one proposal", async () => {
			const { oldId, newId } = await seedIdentities()
			const proposal = await seedMetadataProposal(oldId, oldId)
			await pool.query(
				"INSERT INTO metadata_votes (proposal_id, voter_id, approve) VALUES ($1, $2, FALSE), ($1, $3, TRUE)",
				[proposal, oldId, newId]
			)

			await migrate("sess-metadata-votes")

			expect(await votesOn(proposal)).toEqual([{ voter_id: oldId, approve: false }])
		})

		it("restores metadata proposals and votes on undo", async () => {
			const { oldId, newId } = await seedIdentities()
			const proposal = await seedMetadataProposal(newId, oldId)
			await pool.query(
				"INSERT INTO metadata_votes (proposal_id, voter_id, approve) VALUES ($1, $2, TRUE), ($1, $3, TRUE)",
				[proposal, oldId, newId]
			)

			const auditId = await migrate("sess-metadata-undo")
			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })

			expect(
				await one("SELECT proposer_id FROM metadata_proposals WHERE id = $1", [proposal])
			).toEqual({ proposer_id: newId })
			expect(await votesOn(proposal)).toEqual(
				[
					{ voter_id: oldId, approve: true },
					{ voter_id: newId, approve: true },
				].sort((a, b) => a.voter_id - b.voter_id)
			)
		})

		async function seedFlagCase(lyricOwnerId: number) {
			const lyric = await insertLyric(lyricOwnerId, "vidFlagCase")
			const row = await one<{ id: number }>(
				"INSERT INTO report_cases (lyrics_id) VALUES ($1) RETURNING id",
				[lyric]
			)
			return row.id
		}

		const flagVotesOn = async (caseId: number) =>
			(
				await pool.query(
					"SELECT voter_id, remove FROM report_case_votes WHERE case_id = $1 ORDER BY voter_id",
					[caseId]
				)
			).rows

		it("regression: merging carries a flag vote to the survivor", async () => {
			const { oldId, newId } = await seedIdentities()
			const flagCase = await seedFlagCase(oldId)
			await pool.query(
				"INSERT INTO report_case_votes (case_id, voter_id, remove) VALUES ($1, $2, TRUE)",
				[flagCase, newId]
			)

			await migrate("sess-flag-vote")

			expect(await flagVotesOn(flagCase)).toEqual([{ voter_id: oldId, remove: true }])
		})

		it("keeps the survivor's flag vote when both identities voted on one case", async () => {
			const { oldId, newId } = await seedIdentities()
			const flagCase = await seedFlagCase(oldId)
			await pool.query(
				"INSERT INTO report_case_votes (case_id, voter_id, remove) VALUES ($1, $2, FALSE), ($1, $3, TRUE)",
				[flagCase, oldId, newId]
			)

			await migrate("sess-flag-votes")

			expect(await flagVotesOn(flagCase)).toEqual([{ voter_id: oldId, remove: false }])
		})

		it("restores flag votes on undo", async () => {
			const { oldId, newId } = await seedIdentities()
			const flagCase = await seedFlagCase(oldId)
			await pool.query(
				"INSERT INTO report_case_votes (case_id, voter_id, remove, note) VALUES ($1, $2, FALSE, 'fine'), ($1, $3, TRUE, NULL)",
				[flagCase, oldId, newId]
			)

			const auditId = await migrate("sess-flag-undo")
			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })

			expect(await flagVotesOn(flagCase)).toEqual(
				[
					{ voter_id: oldId, remove: false },
					{ voter_id: newId, remove: true },
				].sort((a, b) => a.voter_id - b.voter_id)
			)
			expect(
				await one("SELECT note FROM report_case_votes WHERE case_id = $1 AND voter_id = $2", [
					flagCase,
					oldId,
				])
			).toEqual({ note: "fine" })
		})

		it("refuses to restore over a council action taken after commit", async () => {
			const { oldId } = await seedIdentities()
			const auditId = await migrate("sess-council-interim")
			await pool.query(
				"INSERT INTO council_events (actor_id, kind, source, ref_id) VALUES ($1, 'reject', 'web', 77)",
				[oldId]
			)
			expect(await restoreFromSnapshot(env, auditId)).toEqual({ error: "HAS_INTERIM_ACTIVITY" })
		})
	})

	describe("vote integrity", () => {
		const OTHER_KEY = `${"c".repeat(58)}strike`

		async function seedOther(): Promise<number> {
			await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'z')", [OTHER_KEY])
			return (
				await one<{ id: number }>("INSERT INTO users (key_id) VALUES ($1) RETURNING id", [
					OTHER_KEY,
				])
			).id
		}

		async function seedStrike(
			submitterId: number,
			undo?: { at: number; by: number }
		): Promise<number> {
			const row = await one<{ id: number }>(
				`INSERT INTO vote_strikes
					(submitter_id, kind, detected_at, key_count, vote_count, repeat, backfill, undone_at, undone_by)
					VALUES ($1, 'ring', 1000, 3, 9, FALSE, FALSE, $2, $3) RETURNING id`,
				[submitterId, undo?.at ?? null, undo?.by ?? null]
			)
			return row.id
		}

		async function markKey(
			userId: number,
			mark: { votes_discounted_at: number | null; vote_strike_id: number | null }
		) {
			await pool.query(
				"UPDATE users SET votes_discounted_at = $1, vote_strike_id = $2 WHERE id = $3",
				[mark.votes_discounted_at, mark.vote_strike_id, userId]
			)
		}

		const markOf = (userId: number) =>
			one<{ votes_discounted_at: number | null; vote_strike_id: number | null }>(
				"SELECT votes_discounted_at, vote_strike_id FROM users WHERE id = $1",
				[userId]
			)

		const strikeOwners = (strikeId: number) =>
			one<{ submitter_id: number; undone_by: number | null }>(
				"SELECT submitter_id, undone_by FROM vote_strikes WHERE id = $1",
				[strikeId]
			)

		describe("regressions", () => {
			it("regression: merging an identity that has a vote strike succeeds and the strike points at the survivor", async () => {
				const { oldId, newId } = await seedIdentities()
				const strike = await seedStrike(newId)

				await migrate("sess-strike-submitter")

				expect(await strikeOwners(strike)).toEqual({ submitter_id: oldId, undone_by: null })
				expect(await num("SELECT count(*)::int n FROM users WHERE id = $1", [newId])).toBe(0)
			})

			it("regression: merging an identity that undid a strike carries undone_by to the survivor", async () => {
				const { oldId, newId } = await seedIdentities()
				const other = await seedOther()
				const strike = await seedStrike(other, { at: 2000, by: newId })

				await migrate("sess-strike-undone-by")

				expect(await strikeOwners(strike)).toEqual({ submitter_id: other, undone_by: oldId })
			})

			it("regression: a discounted merged-away key keeps its votes discounted on the survivor", async () => {
				const { oldId, newId } = await seedIdentities()
				const other = await seedOther()
				const strike = await seedStrike(other)
				await markKey(newId, { votes_discounted_at: 1500, vote_strike_id: strike })
				const lyric = await insertLyric(other, "vidDiscounted")
				await pool.query("UPDATE lyrics SET effective_score = 0.9, vote_count = 3 WHERE id = $1", [
					lyric,
				])
				await pool.query(
					"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1, $2, 1, 0)",
					[lyric, newId]
				)

				await migrate("sess-discounted")

				expect(await markOf(oldId)).toEqual({ votes_discounted_at: 1500, vote_strike_id: strike })
				const rep = await one<{ reputation: number }>(
					"SELECT reputation FROM users WHERE id = $1",
					[oldId]
				)
				expect(Number(rep.reputation)).toBeCloseTo(1.0)
			})
		})

		describe("edge cases", () => {
			it("keeps the earliest discount when both identities are discounted", async () => {
				const { oldId, newId } = await seedIdentities()
				const other = await seedOther()
				const late = await seedStrike(other)
				const early = await seedStrike(other)
				await markKey(oldId, { votes_discounted_at: 1900, vote_strike_id: late })
				await markKey(newId, { votes_discounted_at: 1200, vote_strike_id: early })

				await migrate("sess-both-discounted")

				expect(await markOf(oldId)).toEqual({ votes_discounted_at: 1200, vote_strike_id: early })
			})

			it("carries strikes against both identities to the survivor", async () => {
				const { oldId, newId } = await seedIdentities()
				const own = await seedStrike(oldId)
				const merged = await seedStrike(newId)

				await migrate("sess-both-struck")

				expect(await strikeOwners(own)).toEqual({ submitter_id: oldId, undone_by: null })
				expect(await strikeOwners(merged)).toEqual({ submitter_id: oldId, undone_by: null })
			})

			it("leaves the survivor unmarked when neither identity was struck or discounted", async () => {
				const { oldId } = await seedIdentities()

				await migrate("sess-neither-struck")

				expect(await markOf(oldId)).toEqual({ votes_discounted_at: null, vote_strike_id: null })
			})

			it("keeps the survivor's own discount when only the survivor is discounted", async () => {
				const { oldId } = await seedIdentities()
				const other = await seedOther()
				const strike = await seedStrike(other)
				await markKey(oldId, { votes_discounted_at: 1700, vote_strike_id: strike })

				await migrate("sess-survivor-discounted")

				expect(await markOf(oldId)).toEqual({ votes_discounted_at: 1700, vote_strike_id: strike })
			})

			it("carries the council-cleared marker so detection never flags the survivor again", async () => {
				const { oldId, newId } = await seedIdentities()
				const other = await seedOther()
				const cleared = await seedStrike(other, { at: 2000, by: other })
				await markKey(newId, { votes_discounted_at: null, vote_strike_id: cleared })

				await migrate("sess-cleared")

				expect(await markOf(oldId)).toEqual({ votes_discounted_at: null, vote_strike_id: cleared })
			})

			it("keeps the survivor's own cleared marker when both identities were cleared", async () => {
				const { oldId, newId } = await seedIdentities()
				const other = await seedOther()
				const own = await seedStrike(other, { at: 2000, by: other })
				const merged = await seedStrike(other, { at: 2100, by: other })
				await markKey(oldId, { votes_discounted_at: null, vote_strike_id: own })
				await markKey(newId, { votes_discounted_at: null, vote_strike_id: merged })

				await migrate("sess-both-cleared")

				expect(await markOf(oldId)).toEqual({ votes_discounted_at: null, vote_strike_id: own })
			})

			it("a live discount wins over a cleared marker", async () => {
				const { oldId, newId } = await seedIdentities()
				const other = await seedOther()
				const cleared = await seedStrike(other, { at: 2000, by: other })
				const live = await seedStrike(other)
				await markKey(oldId, { votes_discounted_at: null, vote_strike_id: cleared })
				await markKey(newId, { votes_discounted_at: 2500, vote_strike_id: live })

				await migrate("sess-live-wins")

				expect(await markOf(oldId)).toEqual({ votes_discounted_at: 2500, vote_strike_id: live })
			})
		})

		describe("restore", () => {
			it("restores strike ownership and both identities' discount columns exactly", async () => {
				const { oldId, newId } = await seedIdentities()
				const other = await seedOther()
				const cleared = await seedStrike(other, { at: 2000, by: other })
				const live = await seedStrike(other)
				const againstNew = await seedStrike(newId)
				const undoneByNew = await seedStrike(other, { at: 2200, by: newId })
				await markKey(oldId, { votes_discounted_at: null, vote_strike_id: cleared })
				await markKey(newId, { votes_discounted_at: 2500, vote_strike_id: live })

				const auditId = await migrate("sess-strike-restore")
				expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })

				expect(await markOf(oldId)).toEqual({ votes_discounted_at: null, vote_strike_id: cleared })
				expect(await markOf(newId)).toEqual({ votes_discounted_at: 2500, vote_strike_id: live })
				expect(await strikeOwners(againstNew)).toEqual({ submitter_id: newId, undone_by: null })
				expect(await strikeOwners(undoneByNew)).toEqual({ submitter_id: other, undone_by: newId })
				expect(await strikeOwners(cleared)).toEqual({ submitter_id: other, undone_by: other })
			})

			it("refuses to restore over a strike recorded against the survivor after commit", async () => {
				const { oldId } = await seedIdentities()
				const auditId = await migrate("sess-strike-interim")
				await seedStrike(oldId)

				expect(await restoreFromSnapshot(env, auditId)).toEqual({ error: "HAS_INTERIM_ACTIVITY" })
			})

			it("refuses to restore when the survivor's discount changed after commit", async () => {
				const { oldId, newId } = await seedIdentities()
				const other = await seedOther()
				const live = await seedStrike(other)
				await markKey(newId, { votes_discounted_at: 2500, vote_strike_id: live })
				const auditId = await migrate("sess-discount-interim")
				await pool.query("UPDATE vote_strikes SET undone_at = 3000, undone_by = $1 WHERE id = $2", [
					other,
					live,
				])
				await markKey(oldId, { votes_discounted_at: null, vote_strike_id: live })

				expect(await restoreFromSnapshot(env, auditId)).toEqual({ error: "HAS_INTERIM_ACTIVITY" })
				expect(await markOf(oldId)).toEqual({ votes_discounted_at: null, vote_strike_id: live })
			})
		})

		describe("invariants", () => {
			it("survivor reputation after a merge equals a fresh full recompute when the merge creates self votes", async () => {
				const { oldId, newId } = await seedIdentities()
				const other = await seedOther()
				const ownedByNew = await insertLyric(newId, "vidSelfVote")
				const elsewhere = await insertLyric(other, "vidElsewhere")
				await pool.query(
					"UPDATE lyrics SET effective_score = 0.9, vote_count = 3, committee_approved_at = 1 WHERE id IN ($1, $2)",
					[ownedByNew, elsewhere]
				)
				await pool.query(
					"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote) VALUES ($1, $2, 1, 0), ($3, $2, 1, 0)",
					[ownedByNew, oldId, elsewhere]
				)

				await migrate("sess-self-vote-rep")

				const after = await one<{ reputation: number }>(
					"SELECT reputation FROM users WHERE id = $1",
					[oldId]
				)
				await updateReputations(env)
				const fresh = await one<{ reputation: number }>(
					"SELECT reputation FROM users WHERE id = $1",
					[oldId]
				)
				expect(
					await one("SELECT is_self_vote FROM votes WHERE lyrics_id = $1 AND user_id = $2", [
						ownedByNew,
						oldId,
					])
				).toEqual({ is_self_vote: 1 })
				expect(Number(after.reputation)).toBeCloseTo(Number(fresh.reputation))
				expect(Number(after.reputation)).toBeCloseTo(1.1)
			})
		})
	})

	describe("vote budgets", () => {
		const OWNER_KEY = `${"d".repeat(58)}budget`
		const HELD_UNTIL = 2_000_000_000

		const ledgerRows = async () =>
			(
				await pool.query(
					"SELECT user_id, lyrics_id, first_at, counts_at FROM vote_budget_ledger ORDER BY user_id, lyrics_id"
				)
			).rows

		async function seedBudgets() {
			const { oldId, newId } = await seedIdentities()
			await pool.query("INSERT INTO public_keys (key_id, public_key) VALUES ($1, 'o')", [OWNER_KEY])
			const owner = await one<{ id: number }>(
				"INSERT INTO users (key_id) VALUES ($1) RETURNING id",
				[OWNER_KEY]
			)
			const shared = await insertLyric(owner.id, "vidBudget01")
			const onlyNew = await insertLyric(owner.id, "vidBudget02")
			await pool.query(
				"INSERT INTO votes (lyrics_id, user_id, vote, is_self_vote, counts_at) VALUES ($1, $2, -1, 0, $3)",
				[onlyNew, newId, HELD_UNTIL]
			)
			await pool.query(
				`INSERT INTO vote_budget_ledger (user_id, lyrics_id, direction, first_at, counts_at) VALUES
					($1, $3, -1, 100, NULL), ($2, $3, -1, 200, NULL), ($2, $4, -1, 300, $5)`,
				[oldId, newId, shared, onlyNew, HELD_UNTIL]
			)
			return { oldId, newId, shared, onlyNew }
		}

		it("regression: merging carries the merged key's spent budget and held votes to the survivor", async () => {
			const { oldId, shared, onlyNew } = await seedBudgets()

			await migrate("sess-budget")

			expect(await ledgerRows()).toEqual([
				{ user_id: oldId, lyrics_id: shared, first_at: 100, counts_at: null },
				{ user_id: oldId, lyrics_id: onlyNew, first_at: 300, counts_at: HELD_UNTIL },
			])
			expect(
				await one("SELECT counts_at FROM votes WHERE lyrics_id = $1 AND user_id = $2", [
					onlyNew,
					oldId,
				])
			).toEqual({ counts_at: HELD_UNTIL })
		})

		it("regression: undo restores both keys' budgets and keeps a held vote held", async () => {
			const { newId, onlyNew } = await seedBudgets()
			const before = await ledgerRows()

			const auditId = await migrate("sess-budget-undo")
			expect(await restoreFromSnapshot(env, auditId)).toEqual({ restored: true })

			expect(await ledgerRows()).toEqual(before)
			expect(
				await one("SELECT counts_at FROM votes WHERE lyrics_id = $1 AND user_id = $2", [
					onlyNew,
					newId,
				])
			).toEqual({ counts_at: HELD_UNTIL })
		})
	})
})
