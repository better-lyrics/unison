import { config } from "@/config"
import { searchByQuery } from "@/db/search"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedUser,
	wipeRevisionData,
} from "@/test/integration-harness"
import { compress } from "@/utils/compression"
import { normalize, normalizeArtist, normalizeSong } from "@/utils/normalize"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

const TRIGRAM_INDEXES = [
	"idx_lyrics_song_norm_trgm",
	"idx_lyrics_artist_norm_trgm",
	"idx_lyrics_album_norm_trgm",
	"idx_lyrics_song_artist_norm_trgm",
]

interface Fixture {
	videoId: string
	song: string
	artist: string
	album?: string
	isrc?: string
	text: string
	effectiveScore?: number
	voteCount?: number
}

const FIXTURES: Fixture[] = [
	{
		videoId: "dvgZkm1xWPE",
		song: "Viva La Vida",
		artist: "Coldplay",
		album: "Viva La Vida or Death and All His Friends",
		isrc: "GBAYE0800346",
		text: "I used to rule the world seas would rise when I gave the word",
	},
	{
		videoId: "G-cCUt6LQ8M",
		song: "Kyun Dhunde",
		artist: "Vilen",
		album: "Kyun Dhunde",
		text: "kyun dhunde tu mujhe har jagah",
	},
	{
		videoId: "fJ9rUzIMcZQ",
		song: "Bohemian Rhapsody",
		artist: "Queen",
		album: "A Night at the Opera",
		isrc: "GBUM71029604",
		text: "is this the real life is this just fantasy",
	},
	{
		videoId: "hTWKbfoikeg",
		song: "Smells Like Teen Spirit",
		artist: "Nirvana",
		album: "Nevermind",
		text: "load up on guns bring your friends",
	},
	{
		videoId: "Zi_XLOBDo_Y",
		song: "Billie Jean",
		artist: "Michael Jackson",
		album: "Thriller",
		text: "billie jean is not my lover she's just a girl",
	},
	{
		videoId: "SX_ViT4Ra7k",
		song: "夜に駆ける",
		artist: "YOASOBI",
		text: "沈むように溶けてゆくように",
	},
	{
		videoId: "kXYiU_JCYtU",
		song: "Numb",
		artist: "Linkin Park",
		album: "Meteora",
		text: "i'm tired of being what you want me to be",
	},
	{
		videoId: "YQHsXMglC9A",
		song: "Hello",
		artist: "Adele",
		album: "25",
		text: "hello it's me i was wondering",
	},
]

const QUERIES = [
	"viva la vida",
	"coldplay",
	"kyun dhunde",
	"vilen",
	"bohemian",
	"queen bohemian rhapsody",
	"night at the opera",
	"nirvana teen spirit",
	"billie jean michael jackson",
	"yoasobi",
	"夜に駆ける",
	"linkin park numb",
	"hello adele",
	"real life fantasy",
	"GBAYE0800346",
	"dvgZkm1xWPE",
	"completely unrelated words",
]

describeIntegration("searchByQuery (integration)", () => {
	let db: IntegrationDb
	let submitter: number
	const ids = new Map<string, number>()

	async function insertFixture(f: Fixture): Promise<number> {
		const { rows } = await db.pool.query<{ id: number }>(
			`INSERT INTO lyrics
				(video_id, song, artist, album, isrc, duration, song_norm, artist_norm, album_norm,
				 lyrics, format, sync_type, submitter_id, effective_score, upvotes, downvotes,
				 vote_count, lyrics_text_search)
			 VALUES ($1,$2,$3,$4,$5,200,$6,$7,$8,$9,'lrc','linesync',$10,$12,0,0,$13,
				to_tsvector('simple', $11))
			 RETURNING id`,
			[
				f.videoId,
				f.song,
				f.artist,
				f.album ?? null,
				f.isrc ?? null,
				normalizeSong(f.song),
				normalizeArtist(f.artist),
				f.album ? normalize(f.album) : null,
				await compress(f.text),
				submitter,
				f.text,
				f.effectiveScore ?? 1,
				f.voteCount ?? 1,
			]
		)
		return rows[0].id
	}

	beforeAll(async () => {
		db = await openIntegrationDb()
	})

	afterAll(async () => {
		await db.pool.query("DELETE FROM lyrics_video_ids")
		await wipeRevisionData(db)
		await db.pool.end()
	})

	beforeEach(async () => {
		await db.pool.query("DELETE FROM lyrics_video_ids")
		await wipeRevisionData(db)
		submitter = await seedUser(db, "searcher")
		ids.clear()
		for (const f of FIXTURES) ids.set(f.song, await insertFixture(f))
	})

	describe("matching", () => {
		it("finds a lyric by fuzzy song title", async () => {
			const results = await searchByQuery(db.env, "viva la vda", 20)
			expect(results.map((r) => r.id)).toContain(ids.get("Viva La Vida"))
		})

		it("finds a lyric by artist", async () => {
			const results = await searchByQuery(db.env, "linkin park", 20)
			expect(results.map((r) => r.id)).toContain(ids.get("Numb"))
		})

		it("finds a lyric by album", async () => {
			const results = await searchByQuery(db.env, "a night at the opera", 20)
			expect(results.map((r) => r.id)).toContain(ids.get("Bohemian Rhapsody"))
		})

		it("regression: finds a lyric by a mistyped album", async () => {
			const results = await searchByQuery(db.env, "metora", 20)
			expect(results.map((r) => r.id)).toContain(ids.get("Numb"))
		})

		it("finds a lyric through the combined song and artist text", async () => {
			const results = await searchByQuery(db.env, "billie jean michael jackson", 20)
			expect(results[0].id).toBe(ids.get("Billie Jean"))
		})

		it("finds a lyric by its lyrics text", async () => {
			const results = await searchByQuery(db.env, "real life fantasy", 20)
			expect(results.map((r) => r.id)).toContain(ids.get("Bohemian Rhapsody"))
		})

		it("ranks an exact video id match first", async () => {
			const results = await searchByQuery(db.env, "dvgZkm1xWPE", 20)
			expect(results[0].id).toBe(ids.get("Viva La Vida"))
		})

		it("ranks an exact ISRC match first", async () => {
			const results = await searchByQuery(db.env, "GBUM71029604", 20)
			expect(results[0].id).toBe(ids.get("Bohemian Rhapsody"))
		})
	})

	describe("ranking", () => {
		const popular: Fixture[] = [
			{
				videoId: "pop00000001",
				song: "Speakerphone",
				artist: "Rebecca Black",
				text: "call me on the speakerphone",
				effectiveScore: 2,
				voteCount: 80,
			},
			{
				videoId: "pop00000002",
				song: "Too Little, Too Late",
				artist: "Laufey",
				text: "too little too late for me",
				effectiveScore: 2,
				voteCount: 80,
			},
		]

		async function insertAll(extra: Fixture[]): Promise<void> {
			for (const f of [...popular, ...extra]) ids.set(f.song, await insertFixture(f))
		}

		it("ranks an AI song last among equal matches, unless its video id was searched", async () => {
			await insertAll([
				{
					videoId: "izrUfSWD4lA",
					song: "Speakerphone Nights",
					artist: "Velvet Circuit",
					text: "humming down the speakerphone line",
				},
				{
					videoId: "spkNights02",
					song: "Speakerphone Nights (Live)",
					artist: "Harbor Lane",
					text: "nothing in common here",
					effectiveScore: 0,
					voteCount: 0,
				},
				{
					videoId: "spkDays0004",
					song: "Speakerphone Mornings",
					artist: "Paper Lantern",
					text: "nothing shared at all",
				},
				{
					videoId: "quietHarb03",
					song: "Quiet Harbor",
					artist: "Marlow",
					text: "speakerphone nights again",
				},
			])
			const aiSong = ids.get("Speakerphone Nights")
			await db.pool.query(
				"INSERT INTO song_ai_labels (video_id, labelled) VALUES ('izrUfSWD4lA', TRUE)"
			)

			const byTitle = await searchByQuery(db.env, "speakerphone nights", 20)
			const place = (song: string) => byTitle.findIndex((r) => r.id === ids.get(song))
			expect(place("Speakerphone Nights (Live)")).toBeGreaterThanOrEqual(0)
			expect(place("Speakerphone Nights")).toBeGreaterThan(place("Speakerphone Nights (Live)"))
			expect(byTitle[place("Speakerphone Mornings")].match_score).toBeGreaterThanOrEqual(
				config.search.strongMatch
			)
			expect(place("Speakerphone Mornings")).toBeGreaterThan(place("Speakerphone Nights"))
			expect(place("Quiet Harbor")).toBeGreaterThan(place("Speakerphone Nights"))

			const byVideoId = await searchByQuery(db.env, "izrUfSWD4lA", 20)
			expect(byVideoId[0].id).toBe(aiSong)
		})

		it("regression: an exact title and artist match outranks popular partial matches", async () => {
			await insertAll([
				{
					videoId: "raye0000001",
					song: "Black Mascara.",
					artist: "RAYE",
					text: "black mascara running down",
					effectiveScore: 0,
					voteCount: 0,
				},
			])

			for (const q of ["black mascara raye", "raye black mascara", "black mascara"]) {
				const results = await searchByQuery(db.env, q, 20)
				expect(results[0].id, q).toBe(ids.get("Black Mascara."))
			}
		})

		it("regression: a downvoted exact match still outranks unrelated titles", async () => {
			await insertAll([
				{
					videoId: "raye0000001",
					song: "Black Mascara.",
					artist: "RAYE",
					text: "black mascara running down",
					effectiveScore: -1,
					voteCount: 4,
				},
			])

			const results = await searchByQuery(db.env, "black mascara raye", 20)
			expect(results[0].id).toBe(ids.get("Black Mascara."))
		})

		it("ranks a title prefix match first", async () => {
			await insertAll([
				{
					videoId: "raye0000001",
					song: "Black Mascara.",
					artist: "RAYE",
					text: "black mascara running down",
					effectiveScore: 0,
					voteCount: 0,
				},
			])

			const results = await searchByQuery(db.env, "black masc", 20)
			expect(results[0].id).toBe(ids.get("Black Mascara."))
		})

		it("matches a title against one artist of a long multi-artist credit", async () => {
			await insertAll([
				{
					videoId: "drake000001",
					song: "Forever",
					artist: "Drake, Kanye West, Lil Wayne, Eminem",
					text: "it may not mean nothing to y'all",
					effectiveScore: 0,
					voteCount: 0,
				},
				{
					videoId: "alpha000001",
					song: "Forever Young",
					artist: "Alphaville",
					text: "let us die young or let us live forever",
					effectiveScore: 2,
					voteCount: 80,
				},
			])

			const results = await searchByQuery(db.env, "forever drake", 20)
			expect(results[0].id).toBe(ids.get("Forever"))
		})

		it("regression: a lyric line finds its song above weak title matches", async () => {
			await insertAll([
				{
					videoId: "mock0000001",
					song: "Mockingbird",
					artist: "Eminem",
					text: "now hush little baby don't you cry everything's gonna be alright",
					effectiveScore: 0,
					voteCount: 0,
				},
			])

			const results = await searchByQuery(db.env, "hush little baby", 20)
			expect(results[0].id).toBe(ids.get("Mockingbird"))
		})

		it("keeps a strong title match above a lyric line match", async () => {
			await insertAll([
				{
					videoId: "cover000001",
					song: "Cover Song",
					artist: "Someone",
					text: "i keep singing hello adele all night",
					effectiveScore: 2,
					voteCount: 80,
				},
			])

			const results = await searchByQuery(db.env, "hello adele", 20)
			expect(results[0].id).toBe(ids.get("Hello"))
		})

		it("breaks a relevance tie by quality", async () => {
			await insertAll([
				{
					videoId: "numb0000002",
					song: "Numb",
					artist: "Linkin Park",
					album: "Meteora",
					text: "i'm tired of being what you want me to be",
					effectiveScore: 3,
					voteCount: 40,
				},
			])

			const results = await searchByQuery(db.env, "linkin park numb", 20)
			expect(results[0].video_id).toBe("numb0000002")
			expect(results[1].video_id).toBe("kXYiU_JCYtU")
		})

		it("ranks an exact title above popular longer titles that contain it", async () => {
			await insertAll([
				{
					videoId: "numbNight01",
					song: "Numb the Quiet Night",
					artist: "Harbor Lane",
					text: "nothing in common here",
					effectiveScore: 5,
					voteCount: 90,
				},
			])

			const results = await searchByQuery(db.env, "numb", 20)
			expect(results[0].id).toBe(ids.get("Numb"))
		})

		it("ranks a line sung in order above a popular song with the same words scattered", async () => {
			await insertAll([
				{
					videoId: "scatter0001",
					song: "Scattered",
					artist: "Marlow",
					text: "harbour over paper the drifting lantern paper lantern drifting harbour",
					effectiveScore: 5,
					voteCount: 90,
				},
				{
					videoId: "inorder0001",
					song: "Ordered",
					artist: "Marlow",
					text: "tonight a paper lantern drifting over the harbour",
				},
			])

			const results = await searchByQuery(db.env, "paper lantern drifting over the harbour", 20)
			expect(results[0].id).toBe(ids.get("Ordered"))
		})

		it("regression: a junk stored ISRC never claims the identifier bucket", async () => {
			await db.pool.query("UPDATE lyrics SET isrc = 'LOVE' WHERE id = $1", [ids.get("Numb")])

			const results = await searchByQuery(db.env, "love", 20)
			expect(results.map((r) => r.id)).not.toContain(ids.get("Numb"))
		})

		it("finds an ISRC typed in lowercase or with separators", async () => {
			for (const q of ["gbum71029604", "GB-UM7-10-29604"]) {
				const results = await searchByQuery(db.env, q, 20)
				expect(results[0]?.id, q).toBe(ids.get("Bohemian Rhapsody"))
			}
		})
	})

	describe("edge cases", () => {
		it("returns nothing for a query below the minimum length", async () => {
			expect(await searchByQuery(db.env, "a", 20)).toEqual([])
		})

		it("returns nothing for whitespace", async () => {
			expect(await searchByQuery(db.env, "   ", 20)).toEqual([])
		})

		it("returns nothing when nothing is similar", async () => {
			expect(await searchByQuery(db.env, "zzqxv wkkp", 20)).toEqual([])
		})

		it("matches a non-Latin title", async () => {
			const results = await searchByQuery(db.env, "夜に駆ける", 20)
			expect(results.map((r) => r.id)).toContain(ids.get("夜に駆ける"))
		})

		it("finds a title written without spaces by a piece from its middle", async () => {
			const results = await searchByQuery(db.env, "に駆け", 20)
			expect(results.map((r) => r.id)).toContain(ids.get("夜に駆ける"))
		})

		it("treats LIKE wildcards and quotes as plain text", async () => {
			await expect(searchByQuery(db.env, "100% 'hello'_", 20)).resolves.toBeInstanceOf(Array)
		})

		it("respects the limit", async () => {
			expect((await searchByQuery(db.env, "vi", 50)).length).toBeGreaterThan(1)
			expect(await searchByQuery(db.env, "vi", 1)).toHaveLength(1)
		})

		it("regression: hidden lyrics never crowd out a visible lyric line match", async () => {
			const text = "seven paper boats beneath the station clock"
			for (let n = 0; n < 8; n++) {
				await insertFixture({
					videoId: `crowded000${n}`,
					song: `Copy ${n}`,
					artist: "Marlow",
					text,
				})
			}
			await db.pool.query(
				"UPDATE lyrics SET vote_hidden_since = 1700000000 WHERE song LIKE 'Copy %'"
			)
			const visible = await insertFixture({
				videoId: "crowded0009",
				song: "Platform Two",
				artist: "Harbor Lane",
				text: `quietly ${text} tonight`,
			})

			const results = await searchByQuery(db.env, "paper boats beneath the station", 1)
			expect(results.map((r) => r.id)).toEqual([visible])
		})

		it("regression: a small limit keeps the best version of a lyric line match", async () => {
			for (const [n, effectiveScore] of [-1, 0, 3, 1].entries()) {
				await insertFixture({
					videoId: `versions00${n}`,
					song: "Platform Two",
					artist: "Harbor Lane",
					text: "seven paper boats beneath the station clock",
					effectiveScore,
					voteCount: 10,
				})
			}

			const results = await searchByQuery(db.env, "paper boats beneath the station", 1)
			expect(results.map((r) => r.effective_score)).toEqual([3])
		})

		it("regression: a verse longer than the query limit still finds its song", async () => {
			const verse = `paper ${Array.from({ length: 60 }, (_, n) => `lantern${n}`).join(" ")}`
			const id = await insertFixture({
				videoId: "longverse01",
				song: "Platform Two",
				artist: "Harbor Lane",
				text: verse,
			})

			const results = await searchByQuery(db.env, verse, 20)
			expect(results.map((r) => r.id)).toContain(id)
		})

		it("skips deleted lyrics", async () => {
			await db.pool.query(
				`UPDATE lyrics SET deleted_at = 1700000000, deleted_by_user_id = $2,
					deleted_by_role = 'submitter' WHERE id = $1`,
				[ids.get("Numb"), submitter]
			)
			const results = await searchByQuery(db.env, "linkin park numb", 20)
			expect(results.map((r) => r.id)).not.toContain(ids.get("Numb"))
		})
	})

	describe("invariants", () => {
		it("returns the same rows in the same order on repeat calls", async () => {
			const first = await searchByQuery(db.env, "coldplay viva", 20)
			const second = await searchByQuery(db.env, "coldplay viva", 20)
			expect(second.map((r) => r.id)).toEqual(first.map((r) => r.id))
		})

		it("returns every pooled connection after concurrent searches", async () => {
			await Promise.all(QUERIES.map((q) => searchByQuery(db.env, q, 20)))
			expect(db.pool.idleCount).toBe(db.pool.totalCount)
		})
	})

	describe("error paths", () => {
		it("rejects on a database error and keeps later searches working", async () => {
			await expect(searchByQuery(db.env, "bad\u0000query", 20)).rejects.toThrow()
			const results = await searchByQuery(db.env, "coldplay", 20)
			expect(results.map((r) => r.id)).toContain(ids.get("Viva La Vida"))
		})
	})

	describe("regressions", () => {
		it("regression: a long query uses the indexes instead of scanning lyrics", async () => {
			await db.pool.query(
				`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics,
					format, sync_type, submitter_id)
				 SELECT 'fill' || lpad(n::text, 7, '0'), 'Filler', 'Nobody', 200, md5(n::text),
					md5((-n)::text), (SELECT string_agg(md5(n || '-' || k), '') FROM generate_series(1, 55) k), 'plain', 'plain', $1
				 FROM generate_series(1, 5000) n`,
				[submitter]
			)
			await db.pool.query("ANALYZE lyrics")
			const plans: string[] = []
			const explained = (sql: string, params: unknown[] = []) => ({
				bind: (...bound: unknown[]) => explained(sql, bound),
				all: async () => {
					let n = 0
					const numbered = sql.replace(/\?/g, () => `$${++n}`)
					const { rows } = await db.pool.query(`EXPLAIN ${numbered}`, params)
					plans.push(rows.map((r) => r["QUERY PLAN"]).join("\n"))
					return { results: [] }
				},
			})
			const env = { ...db.env, DB: { prepare: explained } } as unknown as typeof db.env

			const line = "the quiet harbour lights we left behind that long winter evening "
			await searchByQuery(env, line.repeat(3), 20)

			expect(plans).toHaveLength(2)
			expect(plans[0]).toContain("idx_lyrics_words")
			for (const plan of plans) expect(plan).not.toMatch(/Seq Scan on lyrics/)
		})

		it("regression: trigram indexes skip the GIN pending list", async () => {
			const { rows } = await db.pool.query<{ relname: string; reloptions: string[] | null }>(
				"SELECT relname, reloptions FROM pg_class WHERE relname = ANY($1) ORDER BY relname",
				[TRIGRAM_INDEXES]
			)
			expect(rows.map((r) => r.relname)).toEqual([...TRIGRAM_INDEXES].sort())
			for (const row of rows) expect(row.reloptions, row.relname).toContain("fastupdate=off")
		})
	})
})
