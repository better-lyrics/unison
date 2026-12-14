import { config } from "@/config"
import { setBanned } from "@/db/bans"
import { softDeleteLyrics, submitLyrics } from "@/db/lyrics"
import { type RankingPayload, cacheSharedRanking } from "@/db/rankings"
import {
	DIRTY_VIDEOS_KEY,
	REFRESHING_VIDEOS_KEY,
	rankingCacheKey,
	rankingVersionKey,
} from "@/db/serve-cache"
import { castVote } from "@/db/votes"
import { backfillEffectiveVotes } from "@/jobs/backfill-effective-votes"
import { flushDirtyVideos, startRefreshFlusher } from "@/jobs/refresh-flusher"
import { resyncVoteCounts } from "@/jobs/resync-vote-counts"
import { recalculateScore } from "@/jobs/score-updater"
import { lyricsRoutes } from "@/routes/lyrics"
import { providerEntryRoutes, rankingRoutes } from "@/routes/provider-entries"
import {
	type IntegrationDb,
	describeIntegration,
	holdRowLock,
	openIntegrationDb,
	seedSession,
	seedUser,
	wipeRevisionData,
} from "@/test/integration-harness"
import type { LyricsSubmission } from "@/types"
import { priorOf, voteScore } from "@/utils/provider-ranking"
import { Elysia } from "elysia"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const VIDEO = "Ugr4KKK_SqY"
const OTHER_VIDEO = "lkW3jsz0Gnc"
const fp = (n: number) => `blf1:${n.toString(16).padStart(64, "0")}`
const STANDING_AT = 1_700_000_000

const LANTERNS: LyricsSubmission = {
	videoId: VIDEO,
	song: "Harbour Lights",
	artist: "Example Artist",
	duration: 120,
	lyrics: "[00:01.00] Lanterns swing above the harbour wall\n[00:05.00] Gulls are counting boats",
	format: "lrc",
	syncType: "linesync",
	language: "en",
}

interface LookupBody {
	data: { id: number; videoId: string; variant: string; userVote?: number | null } | null
	ranking: RankingPayload
	challenger?: { id: number; videoId: string; variant: string; lyrics: string }
}

interface Envelope {
	success: boolean
	data?: { message: string; counted?: boolean; countsAt?: number }
	error?: string
}

describeIntegration("provider entry routes (integration)", () => {
	let db: IntegrationDb
	let app: { handle: (req: Request) => Promise<Response> }
	let seq = 0

	const send = async (method: string, path: string, token: string, body: unknown) => {
		const res = await app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
				body: JSON.stringify(body),
			})
		)
		return { status: res.status, body: (await res.json()) as Envelope }
	}

	const syncOf = (provider: string) =>
		provider.endsWith("-richsynced")
			? "syllable"
			: provider.endsWith("-synced") || provider === "yt-captions"
				? "line"
				: "unsynced"

	const entry = (n: number, provider = "spicy-richsynced", videoId = VIDEO) => ({
		videoId,
		fingerprint: fp(n),
		provider,
		syncType: syncOf(provider),
		lineCount: 40,
	})

	const vote = (token: string, n: number, value: 1 | -1, provider?: string) =>
		send("POST", "/provider-entries/vote", token, { ...entry(n, provider), vote: value })

	async function voter(opts: { standing?: boolean; fresh?: boolean } = {}) {
		const keyId = `voter-${++seq}`
		const createdAt = opts.fresh ? Math.floor(Date.now() / 1000) : 1_700_000_000
		const id = await seedUser(db, keyId, createdAt)
		if (opts.standing) {
			await db.pool.query("UPDATE users SET standing_at = $1 WHERE id = $2", [STANDING_AT, id])
		}
		seedSession(db, keyId, keyId)
		return { id, keyId, token: keyId }
	}

	// Each voter's session token is its key id (see voter()).
	const rankings = async (
		videoId = VIDEO,
		token?: string,
		headers: Record<string, string> = {}
	) => {
		const res = await app.handle(
			new Request(`http://localhost/rankings?v=${videoId}`, {
				headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers,
			})
		)
		return { status: res.status, body: (await res.json()) as RankingPayload }
	}

	const dirty = () => [...(db.cache.sets.get(DIRTY_VIDEOS_KEY) ?? [])]

	const entryRow = async (n: number) =>
		(
			await db.pool.query(
				"SELECT upvotes, downvotes, vote_count, providers, vote_hidden_since, report_hidden_at FROM provider_entries WHERE fingerprint = $1",
				[fp(n)]
			)
		).rows[0]

	beforeAll(async () => {
		db = await openIntegrationDb()
		app = new Elysia()
			.use(lyricsRoutes(db.env))
			.use(providerEntryRoutes(db.env))
			.use(rankingRoutes(db.env))
	})

	afterAll(async () => {
		await wipeRevisionData(db)
		await db.pool.end()
	})

	beforeEach(async () => {
		await wipeRevisionData(db)
	})

	afterEach(() => {
		Object.assign(config.providerRanking, { providerVoting: true })
		db.env.BLYRICS_API_INVALIDATE = null
		db.env.BLYRICS_API_REFRESH_SECRET = null
		vi.unstubAllGlobals()
	})

	it("counts an upvote, ranks the entry by the vote term and queues the video for a refresh", async () => {
		const alice = await voter()
		const res = await vote(alice.token, 1, 1)
		expect(res).toEqual({
			status: 200,
			body: { success: true, data: { message: "Vote recorded" } },
		})
		expect(dirty()).toEqual([VIDEO])

		const { status, body } = await rankings(VIDEO, alice.keyId)
		expect(status).toBe(200)
		expect(body).toMatchObject({ schema: 1, videoId: VIDEO, voting: true, unison: null })
		expect(body.priors["bLyrics-richsynced"]).toBe(1)
		expect(body.priors["lrclib-plain"]).toBe(0)
		const [e] = body.entries
		// One voter's say-so does not list the provider, so the entry ranks on its votes alone.
		expect(e).toMatchObject({
			fingerprint: fp(1),
			providers: [],
			voteCount: 1,
			upvotes: 1,
			downvotes: 0,
			effectiveScore: 1,
			proven: false,
			hidden: false,
			userVote: 1,
		})
		expect(e.rank).toBeCloseTo(voteScore(1, 1), 10)
		expect((await rankings(VIDEO)).body.entries[0]).not.toHaveProperty("userVote")
	})

	it("regression: an unsigned x-key-id cannot read another key's provider votes", async () => {
		const alice = await voter()
		await vote(alice.token, 32, -1)
		const peek = await rankings(VIDEO, undefined, { "x-key-id": alice.keyId })
		expect(peek.body.entries.some((e) => "userVote" in e)).toBe(false)
		const lookup = await app.handle(
			new Request(`http://localhost/lyrics?v=${VIDEO}&ranking=1`, {
				headers: { "x-key-id": alice.keyId },
			})
		)
		const { ranking } = (await lookup.json()) as LookupBody
		expect(ranking.entries.some((e) => "userVote" in e)).toBe(false)
	})

	describe("who a lyrics read is personal for", () => {
		// Alice downvotes the primary lyric and a provider entry; Mallory knows her public key id.
		async function aliceVoted() {
			const submitter = await voter()
			const lyric = await submitLyrics(db.env, LANTERNS, submitter.id)
			if (!lyric.created) throw new Error("fixture lyric was not created")
			const alice = await voter()
			await castVote(db.env, lyric.id, alice.id, -1)
			await vote(alice.token, 40, -1)
			return { lyricId: lyric.id, alice, mallory: await voter() }
		}

		const read = async (path: string, headers: Record<string, string>) => {
			const res = await app.handle(new Request(`http://localhost${path}`, { headers }))
			return { status: res.status, body: (await res.json()) as LookupBody & Envelope }
		}

		const votesSeen = async (lyricId: number, headers: Record<string, string>) => {
			const ranked = await read(`/lyrics?v=${VIDEO}&ranking=1`, headers)
			const plain = await read(`/lyrics?v=${VIDEO}`, headers)
			const byId = await read(`/lyrics/${lyricId}`, headers)
			return {
				ranked: ranked.body.data?.userVote,
				entry:
					ranked.body.ranking.entries.find((e) => e.userVote !== undefined)?.userVote ?? "none",
				plain: plain.body.data?.userVote,
				byId: byId.body.data?.userVote,
			}
		}

		it("regression: x-key-id alone reads no lyric or provider vote", async () => {
			const { lyricId, alice } = await aliceVoted()
			expect(await votesSeen(lyricId, { "x-key-id": alice.keyId })).toEqual({
				ranked: undefined,
				entry: "none",
				plain: undefined,
				byId: undefined,
			})
		})

		it("a session bearer reads its own votes", async () => {
			const { lyricId, alice } = await aliceVoted()
			expect(await votesSeen(lyricId, { authorization: `Bearer ${alice.token}` })).toEqual({
				ranked: -1,
				entry: -1,
				plain: -1,
				byId: -1,
			})
		})

		it("the bearer wins over an x-key-id naming another key", async () => {
			const { lyricId, alice, mallory } = await aliceVoted()
			expect(
				await votesSeen(lyricId, {
					authorization: `Bearer ${mallory.token}`,
					"x-key-id": alice.keyId,
				})
			).toEqual({ ranked: null, entry: "none", plain: null, byId: null })
			expect(
				await votesSeen(lyricId, {
					authorization: `Bearer ${alice.token}`,
					"x-key-id": mallory.keyId,
				})
			).toEqual({ ranked: -1, entry: -1, plain: -1, byId: -1 })
		})

		it("a dead session is a 401 on the ranking reads and anonymous elsewhere", async () => {
			const { lyricId, alice } = await aliceVoted()
			const headers = { authorization: "Bearer no-such-session", "x-key-id": alice.keyId }
			const ranked = await read(`/lyrics?v=${VIDEO}&ranking=1`, headers)
			expect(ranked.status).toBe(401)
			expect(ranked.body.error).toBe("SESSION_INVALID")
			expect((await rankings(VIDEO, "no-such-session")).status).toBe(401)
			const plain = await read(`/lyrics?v=${VIDEO}`, headers)
			expect(plain.status).toBe(200)
			expect(plain.body.data?.userVote).toBeUndefined()
			expect((await read(`/lyrics/${lyricId}`, headers)).body.data?.userVote).toBeUndefined()
		})
	})

	it("holds a fresh key's vote without pushing it, and drops Unison's own ranking copy", async () => {
		await vote((await voter()).token, 2, 1)
		db.cache.sets.clear()
		db.cache.store.set(rankingCacheKey(VIDEO), "left behind by a missed refresh")
		const fresh = await voter({ fresh: true })
		const res = await vote(fresh.token, 2, 1)
		expect(res.status).toBe(200)
		expect(res.body.data).toMatchObject({ counted: false })
		expect(res.body.data?.countsAt).toBeGreaterThan(Math.floor(Date.now() / 1000))
		expect(dirty()).toEqual([])
		expect(db.cache.store.has(rankingCacheKey(VIDEO))).toBe(false)
		expect((await rankings()).body.entries).toEqual([expect.objectContaining({ voteCount: 1 })])
	})

	it("regression: a held vote cannot create an entry, and leaves no budget spent", async () => {
		const fresh = await voter({ fresh: true })
		const res = await vote(fresh.token, 26, 1)
		expect(res).toEqual({
			status: 409,
			body: {
				success: false,
				data: { message: "Vote held: a held vote cannot add a new entry" },
			},
		})
		expect(await entryRow(26)).toBeUndefined()
		const spent = await db.pool.query("SELECT 1 FROM vote_budget_ledger WHERE user_id = $1", [
			fresh.id,
		])
		expect(spent.rowCount).toBe(0)
	})

	it("regression: caps new entries per video and per key per day", async () => {
		const caps = { ...config.providerRanking.entryCaps }
		try {
			Object.assign(config.providerRanking.entryCaps, { perVideo: 100, perKeyPerDay: 2 })
			const busy = await voter()
			expect((await vote(busy.token, 27, 1)).status).toBe(200)
			expect((await vote(busy.token, 28, 1)).status).toBe(200)
			const third = await vote(busy.token, 29, 1)
			expect(third.status).toBe(409)
			expect(third.body.data?.message).toBe("Too many new entries: try again later")
			// The cap is on new entries: votes on existing ones still go through.
			expect((await vote(busy.token, 27, -1)).status).toBe(200)

			Object.assign(config.providerRanking.entryCaps, { perVideo: 2, perKeyPerDay: 200 })
			expect((await vote((await voter()).token, 30, 1)).status).toBe(409)
			expect((await vote((await voter()).token, 28, 1)).status).toBe(200)
			expect(await entryRow(29)).toBeUndefined()
			expect(await entryRow(30)).toBeUndefined()
		} finally {
			Object.assign(config.providerRanking.entryCaps, caps)
		}
	})

	it("regression: a claim under another sync type is its own entry and cannot change the honest one", async () => {
		const squatter = await voter()
		await vote(squatter.token, 31, 1, "spicy-synced")
		const honest = await voter()
		await vote(honest.token, 31, 1, "spicy-richsynced")
		const rows = await db.pool.query(
			"SELECT sync_type, vote_count FROM provider_entries WHERE fingerprint = $1 ORDER BY sync_type",
			[fp(31)]
		)
		expect(rows.rows).toEqual([
			{ sync_type: "line", vote_count: 1 },
			{ sync_type: "syllable", vote_count: 1 },
		])
		const listed = (await rankings()).body.entries
		expect(listed.map((e) => e.syncType).sort()).toEqual(["line", "syllable"])

		const removed = await send("DELETE", "/provider-entries/vote", honest.token, {
			videoId: VIDEO,
			fingerprint: fp(31),
		})
		expect(removed.status).toBe(200)
		const left = await db.pool.query(
			"SELECT sync_type, vote_count FROM provider_entries WHERE fingerprint = $1 ORDER BY sync_type",
			[fp(31)]
		)
		expect(left.rows).toEqual([
			{ sync_type: "line", vote_count: 1 },
			{ sync_type: "syllable", vote_count: 0 },
		])
	})

	it("lists a provider only once two counted votes back it", async () => {
		// A downvote without standing creates the entry but does not count, so nothing lists it yet.
		await vote((await voter()).token, 20, -1, "bLyrics-richsynced")
		const fresh = await voter({ fresh: true })
		expect((await vote(fresh.token, 20, 1, "bLyrics-richsynced")).body.data).toMatchObject({
			counted: false,
		})
		await send("POST", "/provider-entries/report", (await voter()).token, {
			...entry(20, "bLyrics-richsynced"),
			reason: "other",
		})
		expect(await entryRow(20)).toMatchObject({ providers: [] })
		// The held voter still sees the entry under the provider they rated.
		const own = (await rankings(VIDEO, fresh.keyId)).body.entries
		expect(own).toEqual([
			expect.objectContaining({
				fingerprint: fp(20),
				providers: ["bLyrics-richsynced"],
				userVote: 1,
			}),
		])

		const counted = await voter()
		await vote(counted.token, 20, 1, "spicy-richsynced")
		expect(await entryRow(20)).toMatchObject({ providers: [] })
		await vote((await voter()).token, 20, 1, "spicy-richsynced")
		expect(await entryRow(20)).toMatchObject({ providers: ["spicy-richsynced"] })
		// A repeated vote claiming another provider changes nothing.
		expect((await vote(counted.token, 20, 1, "bLyrics-richsynced")).status).toBe(409)
		expect(await entryRow(20)).toMatchObject({ providers: ["spicy-richsynced"] })
		expect((await rankings()).body.entries[0].rank).toBeCloseTo(
			priorOf("spicy-richsynced") + voteScore(1, 2),
			10
		)
	})

	it("drops a banned voter's provider votes at once", async () => {
		const a = await voter()
		const b = await voter()
		await vote(a.token, 21, 1)
		await vote(b.token, 21, 1)
		expect(await entryRow(21)).toMatchObject({ upvotes: 2, providers: ["spicy-richsynced"] })
		await setBanned(db.env, b.keyId, true)
		expect(await entryRow(21)).toMatchObject({ upvotes: 1, providers: [] })
	})

	it("scores a downvote only from a voter with standing, and one standing upvote proves the entry", async () => {
		const plain = await voter()
		await vote(plain.token, 3, -1)
		expect(await entryRow(3)).toMatchObject({ downvotes: 0, vote_count: 0 })

		const trusted = await voter({ standing: true })
		await vote(trusted.token, 3, -1)
		expect(await entryRow(3)).toMatchObject({ downvotes: 1, vote_count: 1 })

		const backer = await voter({ standing: true })
		await vote(backer.token, 4, 1)
		expect((await rankings()).body.entries.find((e) => e.fingerprint === fp(4))?.proven).toBe(true)
	})

	it("records every provider that serves a fingerprint and ranks it by the best prior", async () => {
		for (const provider of ["lrclib-synced", "lrclib-synced", "bLyrics-synced", "bLyrics-synced"]) {
			await vote((await voter()).token, 5, 1, provider)
		}
		const e = (await rankings()).body.entries[0]
		expect(e.providers).toEqual(["bLyrics-synced", "lrclib-synced"])
		expect(e.rank).toBeCloseTo(priorOf("bLyrics-synced") + voteScore(1, 4), 10)
	})

	it("stores the effective vote count on a lyric and backfills the same value", async () => {
		const submitter = await voter()
		const lyric = await submitLyrics(db.env, LANTERNS, submitter.id)
		if (!lyric.created) throw new Error("fixture lyric was not created")
		const heavy = await voter()
		await db.pool.query("UPDATE users SET reputation = 3 WHERE id = $1", [heavy.id])
		for (const id of [heavy.id, (await voter()).id, (await voter()).id])
			await castVote(db.env, lyric.id, id, 1)
		await recalculateScore(db.env, lyric.id, { waitForLock: true })
		const stored = async () =>
			(await db.pool.query("SELECT effective_votes FROM lyrics WHERE id = $1", [lyric.id])).rows[0]
				.effective_votes
		const scored = Number(await stored())
		// Weights 3, 1, 1: (Σw)² / Σw² = 25 / 11.
		expect(scored).toBeCloseTo(25 / 11, 10)

		await db.pool.query("UPDATE lyrics SET effective_votes = NULL WHERE id = $1", [lyric.id])
		expect((await backfillEffectiveVotes(db.env)).updated).toBeGreaterThanOrEqual(1)
		expect(Number(await stored())).toBeCloseTo(scored, 10)
		expect((await backfillEffectiveVotes(db.env)).updated).toBe(0)
	})

	it("regression: the effective votes backfill skips a lyric a recalculation holds instead of waiting", async () => {
		const submitter = await voter()
		const held = await submitLyrics(db.env, LANTERNS, submitter.id)
		const free = await submitLyrics(
			db.env,
			{ ...LANTERNS, videoId: OTHER_VIDEO, song: "Paper Boats" },
			submitter.id
		)
		if (!held.created || !free.created) throw new Error("fixture lyric was not created")
		await db.pool.query("UPDATE lyrics SET effective_votes = NULL")
		const release = await holdRowLock(db.pool, "SELECT 1 FROM lyrics WHERE id = $1 FOR UPDATE", [
			held.id,
		])
		try {
			expect(await backfillEffectiveVotes(db.env)).toEqual({ updated: 1 })
		} finally {
			await release()
		}
		const rows = await db.pool.query(
			"SELECT id, effective_votes FROM lyrics WHERE id = ANY($1) ORDER BY id",
			[[held.id, free.id]]
		)
		expect(rows.rows.find((r) => r.id === held.id)?.effective_votes).toBeNull()
		expect(Number(rows.rows.find((r) => r.id === free.id)?.effective_votes)).toBe(0)
	})

	it("voids the downvotes of a key that owns a live Unison lyric for the video until it is deleted", async () => {
		const rival = await voter({ standing: true })
		const submitted = await submitLyrics(db.env, LANTERNS, rival.id)
		if (!submitted.created) throw new Error("fixture lyric was not created")

		await vote(rival.token, 6, -1)
		expect(await entryRow(6)).toMatchObject({ downvotes: 0 })
		await vote(rival.token, 7, -1, "lrclib-synced")
		expect(await entryRow(7)).toMatchObject({ downvotes: 0 })

		await softDeleteLyrics(db.env, submitted.id, rival.id, "submitter")
		await resyncVoteCounts(db.env, { downvotedBy: rival.id })
		expect(await entryRow(6)).toMatchObject({ downvotes: 1 })
	})

	it("does not let a key's lyric on another video void its downvotes here", async () => {
		const owner = await voter({ standing: true })
		await submitLyrics(db.env, { ...LANTERNS, videoId: OTHER_VIDEO }, owner.id)
		await vote(owner.token, 8, -1)
		expect(await entryRow(8)).toMatchObject({ downvotes: 1 })
	})

	it("spends one daily downvote budget across lyric and provider votes", async () => {
		const trusted = await voter({ standing: true })
		const submitter = await voter()
		for (let i = 0; i < config.voteBudget.down - 1; i++) {
			const lyric = await submitLyrics(
				db.env,
				{ ...LANTERNS, videoId: `budgetVid${i}`, song: `Budget ${i}` },
				submitter.id
			)
			if (!lyric.created) throw new Error("fixture lyric was not created")
			expect((await castVote(db.env, lyric.id, trusted.id, -1)).countsAt).toBeNull()
		}
		expect((await vote(trusted.token, 9, -1)).body.data).not.toHaveProperty("counted")
		await vote((await voter()).token, 10, 1)
		const over = await vote(trusted.token, 10, -1)
		expect(over.body.data).toMatchObject({ counted: false })
		expect(await entryRow(10)).toMatchObject({ downvotes: 0 })
	})

	it("removes a vote and rejects a repeat or a missing one", async () => {
		const a = await voter()
		await vote(a.token, 11, 1)
		expect(await vote(a.token, 11, 1)).toMatchObject({
			status: 409,
			body: { success: false, code: "ALREADY_VOTED" },
		})
		const removed = await send("DELETE", "/provider-entries/vote", a.token, {
			videoId: VIDEO,
			fingerprint: fp(11),
		})
		expect(removed).toEqual({
			status: 200,
			body: { success: true, data: { message: "Vote removed" } },
		})
		expect(await entryRow(11)).toMatchObject({ upvotes: 0, vote_count: 0 })
		const again = await send("DELETE", "/provider-entries/vote", a.token, {
			videoId: VIDEO,
			fingerprint: fp(11),
		})
		expect(again.status).toBe(404)
	})

	it("rejects malformed entries and unknown providers", async () => {
		const a = await voter()
		const bad = [
			{ ...entry(12), fingerprint: "blf1:abc" },
			{ ...entry(12), provider: "musixmatch-synced" },
			{ ...entry(12, "unison-synced") },
			{ ...entry(12), provider: "lrclib-synced" },
			{ ...entry(12, "lrclib-plain"), syncType: "line" },
			{ ...entry(12, "yt-captions"), syncType: "word" },
			{ ...entry(12), syncType: "richsync" },
			{ ...entry(12), videoId: "not a video" },
			{ ...entry(12), lineCount: -1 },
		]
		for (const body of bad) {
			expect(
				(await send("POST", "/provider-entries/vote", a.token, { ...body, vote: 1 })).status
			).toBe(400)
		}
		expect(
			(await send("POST", "/provider-entries/vote", a.token, { ...entry(12), vote: 2 })).status
		).toBe(400)
	})

	it("hides an entry after three wrong-song reports from voters with standing", async () => {
		const report = (token: string, reason = "wrong_song") =>
			send("POST", "/provider-entries/report", token, { ...entry(13), reason })
		const nobody = await voter()
		expect((await report(nobody.token)).status).toBe(201)
		// A report that cannot count is not worth a new entry.
		expect(await entryRow(13)).toBeUndefined()
		for (let i = 0; i < 2; i++) await report((await voter({ standing: true })).token)
		expect((await entryRow(13)).report_hidden_at).toBeNull()
		await report((await voter({ standing: true })).token, "bad_sync")
		expect((await entryRow(13)).report_hidden_at).toBeNull()

		const third = await voter({ standing: true })
		expect((await report(third.token)).status).toBe(201)
		expect((await report(third.token)).status).toBe(409)
		expect((await entryRow(13)).report_hidden_at).not.toBeNull()
		expect((await rankings()).body.entries[0]).toMatchObject({ fingerprint: fp(13), hidden: true })
	})

	it("does not count reports from a key that owns a live Unison lyric for the video", async () => {
		const report = (token: string) =>
			send("POST", "/provider-entries/report", token, { ...entry(22), reason: "wrong_song" })
		const rival = await voter({ standing: true })
		const submitted = await submitLyrics(db.env, LANTERNS, rival.id)
		if (!submitted.created) throw new Error("fixture lyric was not created")
		await report(rival.token)
		for (let i = 0; i < 2; i++) await report((await voter({ standing: true })).token)
		expect((await entryRow(22)).report_hidden_at).toBeNull()

		await report((await voter({ standing: true })).token)
		expect((await entryRow(22)).report_hidden_at).not.toBeNull()
	})

	it("regression: replaces a cached ranking from before a config change at the same version", async () => {
		await vote((await voter()).token, 33, 1)
		const version = Number(await db.env.CACHE.bumpVersion(rankingVersionKey(VIDEO), 0))
		const outdated = { ...(await rankings()).body, version, priorsVersion: 0 }
		db.cache.store.set(rankingCacheKey(VIDEO), JSON.stringify(outdated))

		expect((await rankings()).body.priorsVersion).toBe(config.providerRanking.priorsVersion)
		const cached = JSON.parse(db.cache.store.get(rankingCacheKey(VIDEO)) ?? "{}")
		expect(cached).toMatchObject({ version, priorsVersion: config.providerRanking.priorsVersion })
	})

	it("with provider voting off, refuses votes and reports and returns priors only", async () => {
		const a = await voter()
		await vote(a.token, 14, 1)
		Object.assign(config.providerRanking, { providerVoting: false })

		expect(await vote(a.token, 15, 1)).toEqual({
			status: 403,
			body: { success: false, error: "provider_voting_disabled", code: "provider_voting_disabled" },
		})
		const report = await send("POST", "/provider-entries/report", a.token, {
			...entry(15),
			reason: "other",
		})
		expect(report.status).toBe(403)

		const { status, body } = await rankings(VIDEO, a.keyId)
		expect(status).toBe(200)
		expect(body).toMatchObject({ voting: false, entries: [], priorsVersion: 1, w: 2 })
		expect(Object.keys(body.priors)).toHaveLength(16)
	})

	describe("GET /lyrics with ranking=1", () => {
		const lookup = async (query: string, keyId?: string) => {
			const res = await app.handle(
				new Request(`http://localhost/lyrics?${query}`, {
					headers: keyId ? { "x-key-id": keyId } : {},
				})
			)
			return { status: res.status, body: (await res.json()) as LookupBody }
		}

		it("answers 200 with a null lyric and the ranking when Unison has no lyric", async () => {
			const res = await lookup(`v=${VIDEO}&ranking=1`)
			expect(res.status).toBe(200)
			expect(res.body.data).toBeNull()
			expect(res.body.ranking).toMatchObject({ videoId: VIDEO, unison: null, voting: true })
			expect((await lookup(`v=${VIDEO}`)).status).toBe(404)
		})

		it("ranks the primary by its Unison source key and leaves the old shape alone without the flag", async () => {
			const submitter = await voter()
			await submitLyrics(db.env, LANTERNS, submitter.id)
			const res = await lookup(`v=${VIDEO}&ranking=1`)
			expect(res.body.data).toMatchObject({ videoId: VIDEO, variant: "primary" })
			expect(res.body.data).not.toHaveProperty("userVote")
			expect(res.body.ranking.unison).toMatchObject({
				id: res.body.data?.id,
				syncType: "line",
				rank: priorOf("unison-synced"),
				sealed: false,
				upvotes: 0,
				downvotes: 0,
			})
			const plain = await lookup(`v=${VIDEO}`)
			expect(plain.body).not.toHaveProperty("ranking")
		})

		it("with explore=client, serves the primary and returns the cold challenger beside it", async () => {
			const first = await voter()
			const second = await voter()
			const caller = await voter()
			await submitLyrics(db.env, LANTERNS, first.id)
			await submitLyrics(
				db.env,
				{
					...LANTERNS,
					lyrics: "[00:01.00] Lanterns swing above the harbour\n[00:05.00] Gulls count boats",
				},
				second.id
			)
			const res = await lookup(`v=${VIDEO}&ranking=1&explore=client`, caller.keyId)
			expect(res.body.data?.variant).toBe("primary")
			expect(res.body.challenger).toMatchObject({ variant: "explore", videoId: VIDEO })
			expect(res.body.challenger?.id).not.toBe(res.body.data?.id)
			expect(res.body.challenger?.lyrics).toEqual(expect.any(String))
		})
	})

	describe("refresh flusher", () => {
		const target = { url: "https://worker.example/unison/invalidate", secret: "s3cret" }

		beforeEach(() => {
			db.env.BLYRICS_API_REFRESH_SECRET = "r3fresh"
		})

		const posted = (fetchSpy: ReturnType<typeof vi.fn>, path: string) =>
			fetchSpy.mock.calls
				.filter(([url]) => String(url).endsWith(path))
				.map(([, init]) => JSON.parse(init.body))

		it("pushes each dirty video once with a version that matches its ranking and only goes up", async () => {
			const fetchSpy = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }))
			vi.stubGlobal("fetch", fetchSpy)
			db.env.BLYRICS_API_INVALIDATE = target
			const a = await voter()
			const b = await voter()
			await vote(a.token, 16, 1)
			await vote(b.token, 16, 1)

			expect(await flushDirtyVideos(db.env)).toEqual({
				videos: 1,
				pushed: 1,
				invalidated: 0,
				requeued: 0,
				backlog: 0,
			})
			const [first] = posted(fetchSpy, "/unison/refresh")
			expect(first.items).toHaveLength(1)
			const [item] = first.items
			expect(item).toMatchObject({ videoId: VIDEO, unison: { found: false } })
			expect(item.version).toBe(item.ranking.version)
			expect(item.ranking.entries[0]).toMatchObject({ voteCount: 2 })
			expect(fetchSpy.mock.calls[0][1].headers.authorization).toBe("Bearer r3fresh")
			expect(dirty()).toEqual([])
			expect([...(db.cache.sets.get(REFRESHING_VIDEOS_KEY) ?? [])]).toEqual([])

			await vote((await voter()).token, 16, 1)
			await flushDirtyVideos(db.env)
			const [, second] = posted(fetchSpy, "/unison/refresh")
			const next = second.items[0].version
			expect(next).toBeGreaterThan(item.version)
			const cached = JSON.parse(db.cache.store.get(rankingCacheKey(VIDEO)) ?? "{}")
			expect(cached.version).toBe(next)

			const stale = { ...item.ranking, entries: [] }
			expect(await cacheSharedRanking(db.env, stale)).toBe(false)
			expect(JSON.parse(db.cache.store.get(rankingCacheKey(VIDEO)) ?? "{}").version).toBe(next)

			// Redis lost the counter: the next push still outranks everything the Worker has seen.
			db.cache.store.delete(rankingVersionKey(VIDEO))
			await vote((await voter()).token, 16, 1)
			await flushDirtyVideos(db.env)
			const [, , third] = posted(fetchSpy, "/unison/refresh")
			expect(third.items[0].version).toBeGreaterThan(next)
			expect(third.items[0].version).toBeGreaterThanOrEqual(Date.now() - 60_000)
		})

		it("pushes at most the Worker's 100 items per batch and reports what is left", async () => {
			const fetchSpy = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }))
			vi.stubGlobal("fetch", fetchSpy)
			db.env.BLYRICS_API_INVALIDATE = target
			const batch = config.providerRanking.refresh.batch
			Object.assign(config.providerRanking.refresh, { batch: 500 })
			try {
				const videos = Array.from({ length: 130 }, (_, i) => `backlogVid${i}`)
				await db.env.CACHE.sAdd(DIRTY_VIDEOS_KEY, videos)
				expect(await flushDirtyVideos(db.env)).toMatchObject({
					videos: 100,
					pushed: 100,
					backlog: 30,
				})
				for (const body of posted(fetchSpy, "/unison/refresh")) {
					expect(body.items.length).toBeLessThanOrEqual(100)
				}
				expect(await flushDirtyVideos(db.env)).toMatchObject({ videos: 30, backlog: 0 })
			} finally {
				Object.assign(config.providerRanking.refresh, { batch })
			}
		})

		it("tells the Worker to drop its copies when the refresh queue cannot be written", async () => {
			const fetchSpy = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }))
			vi.stubGlobal("fetch", fetchSpy)
			db.env.BLYRICS_API_INVALIDATE = target
			const sAdd = vi.spyOn(db.cache, "sAdd").mockResolvedValue(false)
			try {
				await vote((await voter()).token, 23, 1)
			} finally {
				sAdd.mockRestore()
			}
			expect(dirty()).toEqual([])
			expect(posted(fetchSpy, "/unison/invalidate")).toEqual([{ videoIds: [VIDEO] }])
		})

		it("falls back to invalidation when the Worker refuses the push", async () => {
			const fetchSpy = vi.fn(async (url: string) =>
				url.endsWith("/unison/refresh")
					? new Response("nope", { status: 500 })
					: new Response("{}", { status: 200 })
			)
			vi.stubGlobal("fetch", fetchSpy)
			db.env.BLYRICS_API_INVALIDATE = target
			await vote((await voter()).token, 17, 1)

			expect(await flushDirtyVideos(db.env)).toEqual({
				videos: 1,
				pushed: 0,
				invalidated: 1,
				requeued: 0,
				backlog: 0,
			})
			const [refused] = posted(fetchSpy, "/unison/refresh")
			// The refused push could still land late, so the invalidation outranks its version.
			expect(posted(fetchSpy, "/unison/invalidate")).toEqual([
				{ videoIds: [VIDEO], versions: { [VIDEO]: refused.items[0].version } },
			])
		})

		it("regression: requeues a batch the Worker heard nothing about instead of dropping it", async () => {
			vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")))
			db.env.BLYRICS_API_INVALIDATE = target
			await vote((await voter()).token, 24, 1)

			expect(await flushDirtyVideos(db.env)).toMatchObject({ videos: 1, requeued: 1 })
			expect(dirty()).toEqual([VIDEO])
			expect([...(db.cache.sets.get(REFRESHING_VIDEOS_KEY) ?? [])]).toEqual([])
		})

		it("requeues on start what a stopped process had claimed but not finished", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })))
			await db.env.CACHE.sAdd(REFRESHING_VIDEOS_KEY, [VIDEO, OTHER_VIDEO])
			const stop = startRefreshFlusher(db.env)
			await stop()
			expect(dirty().sort()).toEqual([OTHER_VIDEO, VIDEO].sort())
			expect(db.cache.sets.has(REFRESHING_VIDEOS_KEY)).toBe(false)
		})

		it("without the refresh secret, invalidates instead of pushing", async () => {
			const fetchSpy = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }))
			vi.stubGlobal("fetch", fetchSpy)
			db.env.BLYRICS_API_INVALIDATE = target
			db.env.BLYRICS_API_REFRESH_SECRET = null
			await vote((await voter()).token, 25, 1)

			expect(await flushDirtyVideos(db.env)).toMatchObject({ pushed: 0, invalidated: 1 })
			expect(posted(fetchSpy, "/unison/refresh")).toEqual([])
			expect(posted(fetchSpy, "/unison/invalidate")).toEqual([{ videoIds: [VIDEO] }])
		})

		it("bumps the version and queues a push for a removal on top of the invalidation", async () => {
			const fetchSpy = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }))
			vi.stubGlobal("fetch", fetchSpy)
			db.env.BLYRICS_API_INVALIDATE = target
			const submitter = await voter()
			const lyric = await submitLyrics(db.env, LANTERNS, submitter.id)
			if (!lyric.created) throw new Error("fixture lyric was not created")
			await flushDirtyVideos(db.env)
			const before = Number(db.cache.store.get(rankingVersionKey(VIDEO)))

			await softDeleteLyrics(db.env, lyric.id, submitter.id, "submitter")
			const bumped = Number(db.cache.store.get(rankingVersionKey(VIDEO)))
			expect(bumped).toBeGreaterThan(before)
			expect(dirty()).toEqual([VIDEO])
			expect(posted(fetchSpy, "/unison/invalidate").at(-1)).toEqual({
				videoIds: [VIDEO],
				versions: { [VIDEO]: bumped },
			})

			await flushDirtyVideos(db.env)
			const last = posted(fetchSpy, "/unison/refresh").at(-1)
			expect(last.items[0]).toMatchObject({ unison: { found: false } })
			expect(last.items[0].version).toBeGreaterThan(bumped)
		})

		it("does not queue a lyric vote that is held", async () => {
			const submitter = await voter()
			const lyric = await submitLyrics(db.env, LANTERNS, submitter.id)
			if (!lyric.created) throw new Error("fixture lyric was not created")
			db.cache.sets.clear()
			const fresh = await voter({ fresh: true })
			const result = await castVote(db.env, lyric.id, fresh.id, 1)
			expect(result.countsAt).not.toBeNull()
			expect(dirty()).toEqual([])

			await castVote(db.env, lyric.id, (await voter()).id, 1)
			expect(dirty()).toEqual([VIDEO])
		})
	})
})
