import { config } from "@/config"
import { httpCompression } from "@/infra/http-compression"
import { readMalformedTtml, readRevisionFixture } from "@/test/lyric-fixtures"
import type { Env, FeedItem } from "@/types"
import { decompress } from "@/utils/compression"
import { canonicalJson, hashPublicKey } from "@/utils/crypto"
import { ISRC_HINT } from "@/utils/isrc"
import { findXmlProblem } from "@/utils/validation"
import { VIDEO_ID_HINT } from "@/utils/video-id"
import { cors } from "@elysiajs/cors"
import { Elysia } from "elysia"
import { describe, expect, it, vi } from "vitest"
import { lyricsRoutes } from "./lyrics"

const baseFeedItem: FeedItem = {
	id: 1,
	video_id: "v",
	song: "S",
	artist: "A",
	album: null,
	isrc: null,
	duration: 100,
	format: "lrc",
	language: null,
	sync_type: "linesync",
	score: 0,
	effective_score: 0,
	vote_count: 0,
	confidence: "low",
	created_at: 1700000000,
}

function makeFeedRow(overrides: Partial<FeedItem> = {}): FeedItem {
	return { ...baseFeedItem, ...overrides }
}

function mineSqlFrom(db: ReturnType<typeof makeMockDB>) {
	const call = db.calls.find((c) => /FROM lyrics\b/i.test(c.sql) && /submitter_id = \?/.test(c.sql))
	if (!call) throw new Error("expected a /mine submissions SELECT call")
	return call
}

interface DBCall {
	sql: string
	params: unknown[]
}

function makeMockDB(queue: unknown[] = []) {
	const calls: DBCall[] = []
	const db = {
		calls,
		prepare(sql: string) {
			return {
				bind(...args: unknown[]) {
					return {
						async first<T>(): Promise<T | null> {
							calls.push({ sql, params: args })
							return (queue.shift() as T) ?? null
						},
						async all<T>(): Promise<{ results: T[] }> {
							calls.push({ sql, params: args })
							return { results: (queue.shift() as T[]) ?? [] }
						},
						async run(): Promise<void> {
							calls.push({ sql, params: args })
							queue.shift()
						},
					}
				},
			}
		},
	}
	return Object.assign(db, {
		transaction: <T>(fn: (tx: typeof db) => Promise<T>): Promise<T> => fn(db),
	})
}

function makeMockCache(store: Record<string, string> = {}) {
	return {
		async get(key: string) {
			return store[key] ?? null
		},
		async put() {},
		async delete() {},
		async keys() {
			return []
		},
		async setNX() {
			return true
		},
	}
}

function makeEnv(
	db: ReturnType<typeof makeMockDB>,
	cache: ReturnType<typeof makeMockCache> = makeMockCache()
): Env {
	const limiter = {
		async limit() {
			return { success: true }
		},
	}
	return {
		DB: db as unknown as Env["DB"],
		CACHE: cache as unknown as Env["CACHE"],
		RATE_LIMITER: limiter as unknown as Env["RATE_LIMITER"],
		READ_RATE_LIMITER: limiter as unknown as Env["READ_RATE_LIMITER"],
		CACHE_TTL_SECONDS: "300",
		DUMPS_ENABLED: false,
		DUMP_PUBLIC_BASE_URL: "",
		DUMP_DATABASE_URL: null,
		B2: null,
		CDN: null,
	}
}

function durationParamOf(call: { params: unknown[] } | undefined): unknown {
	const params = call?.params ?? []
	return params[params.indexOf(config.matching.durationTolerance) - 1]
}

describe("GET /lyrics duration query parsing", () => {
	it("rounds fractional duration before binding to integer SQL column", async () => {
		const db = makeMockDB([null])
		const env = makeEnv(db)
		const app = lyricsRoutes(env)

		const res = await app.handle(
			new Request("http://localhost/lyrics?song=Foo&artist=Bar&duration=29.917460140589583")
		)

		expect(res.status).toBe(404)
		const findCall = db.calls.find((c) => /ABS\(l\.duration - \?\)/.test(c.sql))
		expect(findCall).toBeDefined()
		const durationParam = durationParamOf(findCall)
		expect(durationParam).toBe(30)
		expect(Number.isInteger(durationParam)).toBe(true)
	})

	it("omits duration filter when value is not finite", async () => {
		const db = makeMockDB([null])
		const env = makeEnv(db)
		const app = lyricsRoutes(env)

		const res = await app.handle(
			new Request("http://localhost/lyrics?song=Foo&artist=Bar&duration=notanumber")
		)

		expect(res.status).toBe(404)
		const findCall = db.calls.find((c) => /song_norm/.test(c.sql))
		expect(findCall?.sql).not.toContain("ABS(l.duration")
	})

	it("passes integer duration through unchanged", async () => {
		const db = makeMockDB([null])
		const env = makeEnv(db)
		const app = lyricsRoutes(env)

		await app.handle(new Request("http://localhost/lyrics?song=Foo&artist=Bar&duration=200"))

		const findCall = db.calls.find((c) => /ABS\(l\.duration - \?\)/.test(c.sql))
		expect(durationParamOf(findCall)).toBe(200)
	})
})

describe("GET /lyrics vary header", () => {
	const appWithCors = () =>
		new Elysia()
			.use(cors({ origin: true }))
			.use(httpCompression)
			.use(lyricsRoutes(makeEnv(makeMockDB([null, null]))))

	const get = (path: string) =>
		appWithCors().handle(
			new Request(`http://localhost${path}`, {
				headers: { origin: "https://music.youtube.com", "accept-encoding": "gzip" },
			})
		)

	it("lets a CDN cache a lookup without changing the CORS grant", async () => {
		const res = await get("/lyrics?song=Foo&artist=Bar")

		expect(res.status).toBe(404)
		expect(res.headers.get("vary")).toBe("Origin, Accept-Encoding")
		expect(res.headers.get("access-control-allow-origin")).toBe("https://music.youtube.com")
	})

	it("leaves every other lyrics route on the CORS default", async () => {
		const res = await get("/lyrics/search?q=foo")

		expect(res.headers.get("vary")).toBe("*")
	})
})

describe("GET /lyrics cacheable misses", () => {
	const EDGE_HEADERS = ["cloudflare-cdn-cache-control", "cache-tag", "cache-control"]
	const VIDEO = "/lyrics?v=lkW3jsz0Gnc"

	const edgeHeaders = async (
		path: string,
		{ headers = {}, env = {} }: { headers?: Record<string, string>; env?: Partial<Env> } = {}
	) => {
		const purge = {} as NonNullable<Env["LOOKUP_PURGE"]>
		const app = new Elysia()
			.use(cors({ origin: true }))
			.use(httpCompression)
			.use(lyricsRoutes({ ...makeEnv(makeMockDB()), LOOKUP_PURGE: purge, ...env }))
		const res = await app.handle(new Request(`http://localhost${path}`, { headers }))
		return { status: res.status, headers: EDGE_HEADERS.map((name) => res.headers.get(name)) }
	}

	it("lets only Cloudflare keep a miss, under a tag for each way it can be found", async () => {
		const ttl = "public, max-age=86400"
		expect(await edgeHeaders(VIDEO)).toEqual({
			status: 404,
			headers: [ttl, "lyric-miss,lyric-miss-v-lkW3jsz0Gnc", "no-store"],
		})
		const { headers } = await edgeHeaders("/lyrics?isrc=us-2s7-04-65012&song=Foo&artist=Bar")
		expect(headers[1]).toMatch(/^lyric-miss,lyric-miss-i-US2S70465012,lyric-miss-s-[0-9a-f]{32}$/)
	})

	it("never marks a miss that belongs to one caller", async () => {
		const callers: Record<string, string>[] = [
			{ "x-key-id": "a1".repeat(32) },
			{ authorization: "Bearer expired" },
			{ "x-blyrics-api-key": "wrong" },
			{ "sec-fetch-site": "same-origin" },
		]
		for (const headers of callers) {
			expect(await edgeHeaders(VIDEO, { headers }), Object.keys(headers)[0]).toEqual({
				status: 404,
				headers: [null, null, null],
			})
		}
	})

	it("never marks a miss that no tag can cover, nor any other status", async () => {
		const limited = {
			limit: async () => ({ success: false }),
		} as unknown as Env["READ_RATE_LIMITER"]
		const unmarked = async (status: number, path: string, env?: Partial<Env>) =>
			expect(await edgeHeaders(path, { env }), path).toEqual({
				status,
				headers: [null, null, null],
			})

		await unmarked(404, "/lyrics?v=not%20a%20video%20id")
		await unmarked(404, "/lyrics?isrc=nope")
		await unmarked(404, "/lyrics?spotify=4uLU6hMCjMI75M1A2tKUQC&song=Foo&artist=Bar")
		await unmarked(404, "/lyrics?tidal=x&song=Foo&artist=Bar")
		await unmarked(400, "/lyrics?album=Foo")
		await unmarked(429, VIDEO, { READ_RATE_LIMITER: limited })
		await unmarked(404, VIDEO, { LOOKUP_PURGE: null })
	})

	it("regression: never marks a miss so slow that it could arrive after the repeat purge", async () => {
		vi.useFakeTimers({ toFake: ["performance"] })
		try {
			const { CACHE } = makeEnv(makeMockDB())
			CACHE.get = async () => {
				vi.advanceTimersByTime(config.lookupMisses.purge.repeatAfterMs)
				return null
			}
			const { headers } = await edgeHeaders(VIDEO, { env: { CACHE } })
			expect(headers).toEqual([null, null, null])
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("GET /lyrics/search duration query parsing", () => {
	it("rounds fractional duration before binding to integer SQL column", async () => {
		const db = makeMockDB([[]])
		const env = makeEnv(db)
		const app = lyricsRoutes(env)

		const res = await app.handle(
			new Request("http://localhost/lyrics/search?song=Foo&artist=Bar&duration=29.917460140589583")
		)

		expect(res.status).toBe(200)
		const findCall = db.calls.find((c) => /ABS\(l\.duration - \?\)/.test(c.sql))
		expect(findCall).toBeDefined()
		expect(durationParamOf(findCall)).toBe(30)
	})
})

async function generateKeyPair() {
	return await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])
}

type GeneratedKeyPair = Awaited<ReturnType<typeof generateKeyPair>>

async function exportPublicJwk(keyPair: GeneratedKeyPair): Promise<JsonWebKey> {
	const jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey)
	return jwk as unknown as JsonWebKey
}

async function signPayload(
	payload: object,
	privateKey: GeneratedKeyPair["privateKey"]
): Promise<string> {
	const buf = new TextEncoder().encode(canonicalJson(payload))
	const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, buf)
	const bytes = new Uint8Array(sig)
	let bin = ""
	for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
	return btoa(bin)
}

const RICHSYNC_TTML =
	'<tt xmlns="http://www.w3.org/ns/ttml"><body><div>' +
	'<p begin="0:00.0" end="0:02.0">' +
	'<span begin="0:00.0" end="0:01.0">Hello</span> ' +
	'<span begin="0:01.0" end="0:02.0">world</span>' +
	"</p></div></body></tt>"

const PLAIN_LRC = "Just text\nNo timestamps"

// Word spans present but 3 of 4 collapse to begin===end: the zero-duration
// abuse signature. Should be rejected at submit, not stored as richsync.
const DEGENERATE_TTML =
	'<tt xmlns="http://www.w3.org/ns/ttml"><body><div>' +
	'<p begin="0:00.0" end="0:02.0">' +
	'<span begin="0:00.0" end="0:00.0">How</span> ' +
	'<span begin="0:00.5" end="0:00.5">did</span> ' +
	'<span begin="0:01.0" end="0:01.0">I</span> ' +
	'<span begin="0:01.5" end="0:02.0">know</span>' +
	"</p></div></body></tt>"

async function buildSubmitRequest(
	keyPair: GeneratedKeyPair,
	keyId: string,
	body: Record<string, unknown>
): Promise<Request> {
	const payload = {
		timestamp: Date.now(),
		nonce: "n".repeat(32),
		keyId,
		...body,
	}
	const signature = await signPayload(payload, keyPair.privateKey)
	return new Request("http://localhost/lyrics/submit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ payload, signature }),
	})
}

describe("POST /lyrics/submit syncType override", () => {
	it("overrides client-claimed linesync with detected richsync for word-timed TTML", async () => {
		const keyPair = await generateKeyPair()
		const publicJwk = await exportPublicJwk(keyPair)
		const keyId = await hashPublicKey(publicJwk)

		const db = makeMockDB([
			{ key_id: keyId, public_key: JSON.stringify(publicJwk), created_at: 0 }, // getPublicKey
			{ id: 7, key_id: keyId }, // getOrCreateUser
			{ count: 0 }, // variant cap check
			null, // approvedMetadata
			{ fresh_until: null },
			{ id: 99 }, // INSERT RETURNING id
		])
		const env = makeEnv(db)
		const app = lyricsRoutes(env)

		const req = await buildSubmitRequest(keyPair, keyId, {
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: RICHSYNC_TTML,
			format: "ttml",
			syncType: "linesync",
		})

		const res = await app.handle(req)
		expect(res.status).toBe(201)

		const insertCall = db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))
		expect(insertCall).toBeDefined()
		const syncTypeIndex = 12
		expect(insertCall?.params[syncTypeIndex]).toBe("richsync")
	})

	it("rejects zero-duration-dominated TTML with an explanatory error", async () => {
		const keyPair = await generateKeyPair()
		const publicJwk = await exportPublicJwk(keyPair)
		const keyId = await hashPublicKey(publicJwk)

		const db = makeMockDB([
			{ key_id: keyId, public_key: JSON.stringify(publicJwk), created_at: 0 },
			{ id: 7, key_id: keyId },
		])
		const env = makeEnv(db)
		const app = lyricsRoutes(env)

		const req = await buildSubmitRequest(keyPair, keyId, {
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: DEGENERATE_TTML,
			format: "ttml",
			syncType: "richsync",
		})

		const res = await app.handle(req)
		expect(res.status).toBe(400)

		const body = (await res.json()) as { code: string; hint: string; error: string }
		expect(body.code).toBe("TTML_ZERO_DURATION_WORDS")
		expect(body.hint.toLowerCase()).toContain("word")
		expect(body.hint.toLowerCase()).toContain("time")

		expect(db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))).toBeUndefined()
	})

	it("uses detected plain when client omits syncType for plain LRC content", async () => {
		const keyPair = await generateKeyPair()
		const publicJwk = await exportPublicJwk(keyPair)
		const keyId = await hashPublicKey(publicJwk)

		const db = makeMockDB([
			{ key_id: keyId, public_key: JSON.stringify(publicJwk), created_at: 0 },
			{ id: 7, key_id: keyId },
			{ count: 0 },
			null,
			{ fresh_until: null },
			{ id: 99 },
		])
		const env = makeEnv(db)
		const app = lyricsRoutes(env)

		const req = await buildSubmitRequest(keyPair, keyId, {
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: PLAIN_LRC,
			format: "lrc",
		})

		const res = await app.handle(req)
		expect(res.status).toBe(201)

		const insertCall = db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))
		expect(insertCall?.params[12]).toBe("plain")
	})

	it("does not log a mismatch when client claim matches detection", async () => {
		const keyPair = await generateKeyPair()
		const publicJwk = await exportPublicJwk(keyPair)
		const keyId = await hashPublicKey(publicJwk)

		const db = makeMockDB([
			{ key_id: keyId, public_key: JSON.stringify(publicJwk), created_at: 0 },
			{ id: 7, key_id: keyId },
			{ count: 0 },
			null,
			{ fresh_until: null },
			{ id: 99 },
		])
		const env = makeEnv(db)
		const app = lyricsRoutes(env)

		const req = await buildSubmitRequest(keyPair, keyId, {
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: RICHSYNC_TTML,
			format: "ttml",
			syncType: "richsync",
		})

		const res = await app.handle(req)
		expect(res.status).toBe(201)
		const insertCall = db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))
		expect(insertCall?.params[12]).toBe("richsync")
	})
})

describe("GET /lyrics/mine", () => {
	it("returns 401 when no x-key-id header is present", async () => {
		const db = makeMockDB()
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(new Request("http://localhost/lyrics/mine"))

		expect(res.status).toBe(401)
	})

	it("returns an empty page and undefined nextCursor when no rows match", async () => {
		const db = makeMockDB([{ id: 42 }, []])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine", {
				headers: { "x-key-id": "user-key" },
			})
		)
		const body = (await res.json()) as { data: unknown[]; nextCursor?: number }

		expect(res.status).toBe(200)
		expect(body.data).toEqual([])
		expect(body.nextCursor).toBeUndefined()
	})

	it("uses the default stable ORDER BY when no sort params are provided", async () => {
		const db = makeMockDB([{ id: 42 }, []])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine", {
				headers: { "x-key-id": "user-key" },
			})
		)

		expect(res.status).toBe(200)
		const { sql, params } = mineSqlFrom(db)
		expect(sql).toMatch(/ORDER BY\s+created_at DESC,\s+id DESC/)
		expect(params[0]).toBe(42)
	})

	it("floors fractional cursor values before binding offset", async () => {
		const rows = Array.from({ length: 20 }, (_, i) => makeFeedRow({ id: i + 1 }))
		const db = makeMockDB([{ id: 42 }, rows])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine?limit=20&cursor=40.7", {
				headers: { "x-key-id": "user-key" },
			})
		)

		const { params } = mineSqlFrom(db)
		expect(res.status).toBe(200)
		expect(params).toContain(40)
		expect(params).not.toContain(40.7)
	})

	it("forwards sort=most-voted into the ORDER BY clause", async () => {
		const db = makeMockDB([{ id: 42 }, []])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine?sort=most-voted&sortDir=desc", {
				headers: { "x-key-id": "user-key" },
			})
		)

		expect(res.status).toBe(200)
		const { sql } = mineSqlFrom(db)
		expect(sql).toMatch(/ORDER BY\s+vote_count DESC,\s+id DESC/)
	})

	it("forwards syncType and tier filters into SQL and bound params", async () => {
		const db = makeMockDB([{ id: 42 }, []])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine?syncType=richsync&tier=top-rated", {
				headers: { "x-key-id": "user-key" },
			})
		)

		expect(res.status).toBe(200)
		const { sql, params } = mineSqlFrom(db)
		expect(sql).toContain("sync_type = ?")
		expect(sql).toContain("confidence = 'high'")
		expect(params).toContain("richsync")
	})

	it("treats a non-numeric cursor as offset 0 and omits OFFSET from SQL", async () => {
		const db = makeMockDB([{ id: 42 }, []])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine?cursor=abc", {
				headers: { "x-key-id": "user-key" },
			})
		)

		expect(res.status).toBe(200)
		expect(mineSqlFrom(db).sql).not.toContain("OFFSET")
	})

	it("treats a negative cursor as offset 0 and omits OFFSET from SQL", async () => {
		const db = makeMockDB([{ id: 42 }, []])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine?cursor=-5", {
				headers: { "x-key-id": "user-key" },
			})
		)

		expect(res.status).toBe(200)
		expect(mineSqlFrom(db).sql).not.toContain("OFFSET")
	})

	it("emits nextCursor = offset + items.length when the page is full", async () => {
		const rows = Array.from({ length: 20 }, (_, i) => makeFeedRow({ id: i + 1 }))
		const db = makeMockDB([{ id: 42 }, rows, []])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine?limit=20", {
				headers: { "x-key-id": "user-key" },
			})
		)
		const body = (await res.json()) as { data: unknown[]; nextCursor?: number }

		expect(res.status).toBe(200)
		expect(body.data).toHaveLength(20)
		expect(body.nextCursor).toBe(20)
	})

	it("accumulates nextCursor across pages by adding offset to items.length", async () => {
		const rows = Array.from({ length: 20 }, (_, i) => makeFeedRow({ id: i + 1 }))
		const db = makeMockDB([{ id: 42 }, rows, []])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine?limit=20&cursor=40", {
				headers: { "x-key-id": "user-key" },
			})
		)
		const body = (await res.json()) as { data: unknown[]; nextCursor?: number }

		expect(res.status).toBe(200)
		expect(body.nextCursor).toBe(60)
	})

	it("omits nextCursor when the page is short", async () => {
		const rows = Array.from({ length: 3 }, (_, i) => makeFeedRow({ id: i + 1 }))
		const db = makeMockDB([{ id: 42 }, rows, []])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine?limit=20", {
				headers: { "x-key-id": "user-key" },
			})
		)
		const body = (await res.json()) as { data: unknown[]; nextCursor?: number }

		expect(res.status).toBe(200)
		expect(body.data).toHaveLength(3)
		expect(body.nextCursor).toBeUndefined()
	})

	it("returns 200 with default ORDER BY when sort and syncType are unknown", async () => {
		const db = makeMockDB([{ id: 42 }, []])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine?sort=garbage&syncType=xml", {
				headers: { "x-key-id": "user-key" },
			})
		)

		expect(res.status).toBe(200)
		const { sql } = mineSqlFrom(db)
		expect(sql).toMatch(/ORDER BY\s+created_at DESC,\s+id DESC/)
		expect(sql).not.toMatch(/ORDER BY\s+vote_count/)
		expect(sql).not.toMatch(/ORDER BY\s+effective_score/)
		expect(sql).not.toMatch(/ORDER BY\s+created_at ASC/)
		expect(sql).not.toContain("sync_type = ?")
	})

	it("surfaces a seal mark on an approved own submission without a feed submitter", async () => {
		const boosterKeyId = "b".repeat(64)
		const approved = makeFeedRow({
			id: 7,
			video_id: "vMine",
			submitter_id: 99,
			committee_approved_at: 1700000000,
			committee_approved_by: 40,
		})
		const db = makeMockDB([
			{ id: 99 }, // derive caller
			[approved], // getMySubmissions
			[], // getUserVotesForIds
			[{ id: 40, key_id: boosterKeyId, nickname: "Council Cat" }], // resolveActors users
			[], // getXpForUsers
			[], // getBadgeSummaries
		])
		const cache = {
			async get(key: string) {
				return key === "curator:tier-map" ? JSON.stringify([[boosterKeyId, "legendary"]]) : null
			},
			async put() {},
			async delete() {},
			async keys() {
				return []
			},
			async setNX() {
				return true
			},
		}
		const limiter = {
			async limit() {
				return { success: true }
			},
		}
		const env: Env = {
			DB: db as unknown as Env["DB"],
			CACHE: cache as unknown as Env["CACHE"],
			RATE_LIMITER: limiter as unknown as Env["RATE_LIMITER"],
			READ_RATE_LIMITER: limiter as unknown as Env["READ_RATE_LIMITER"],
			CACHE_TTL_SECONDS: "300",
			DUMPS_ENABLED: false,
			DUMP_PUBLIC_BASE_URL: "",
			DUMP_DATABASE_URL: null,
			B2: null,
			CDN: null,
		}
		const app = lyricsRoutes(env)

		const res = await app.handle(
			new Request("http://localhost/lyrics/mine", {
				headers: { "x-key-id": "user-key" },
			})
		)
		const body = (await res.json()) as { data: Record<string, unknown>[] }

		expect(res.status).toBe(200)
		const first = body.data[0]
		expect(first.marks).toEqual([
			{
				type: "seal",
				label: "Better Lyrics Council Approved (BLCA)",
				icon: "/badges/committee/image.svg",
				by: {
					keyId: boosterKeyId,
					displayName: "Council Cat",
					tier: "legendary",
					level: 1,
					levelProgress: 0,
					badgeCount: 0,
					topBadge: null,
					featured: [],
					avatarUrl: null,
				},
				at: 1700000000,
			},
		])
		expect(first.submitter).toBeUndefined()
		expect(first).toMatchObject({ id: 7, videoId: "vMine", hidden: false })
	})
})

interface VariantRowOverrides {
	id?: number
	video_id?: string
	score?: number
	vote_count?: number
	confidence?: "low" | "medium" | "high"
	hidden?: boolean
}

function makeVariantRow(o: VariantRowOverrides = {}): Record<string, unknown> {
	return {
		id: o.id ?? 1,
		video_id: o.video_id ?? "vid-A",
		song: "Song",
		artist: "Artist",
		album: null,
		isrc: null,
		duration: 200,
		song_norm: "song",
		artist_norm: "artist",
		album_norm: null,
		lyrics: "plain body",
		format: "plain",
		language: null,
		sync_type: "plain",
		score: o.score ?? 0,
		upvotes: 0,
		downvotes: 0,
		effective_score: 0,
		vote_count: o.vote_count ?? 0,
		diversity_bonus: 1,
		confidence: o.confidence ?? "low",
		lyrics_text_search: null,
		created_at: 1700000000,
		deleted_at: null,
		submitter_id: null,
		submitter_key_id: null,
		submitter_reputation: null,
		hidden: o.hidden,
	}
}

describe("GET /lyrics/variants/:videoId", () => {
	it("returns 404 when no variants exist for the videoId", async () => {
		const db = makeMockDB([[]])
		const app = lyricsRoutes(makeEnv(db))
		const res = await app.handle(new Request("http://localhost/lyrics/variants/missing"))
		expect(res.status).toBe(404)
	})

	it("returns variants with userVote null when no auth header is sent", async () => {
		const rows = [makeVariantRow({ id: 1 }), makeVariantRow({ id: 2 })]
		const db = makeMockDB([rows])
		const app = lyricsRoutes(makeEnv(db))
		const res = await app.handle(new Request("http://localhost/lyrics/variants/vid-A"))
		const body = (await res.json()) as { data: Array<{ id: number; userVote: 1 | -1 | null }> }
		expect(res.status).toBe(200)
		expect(body.data).toHaveLength(2)
		expect(body.data[0].userVote).toBeNull()
		expect(body.data[1].userVote).toBeNull()
	})

	it("returns userVote null when only an x-key-id header is sent (variants requires Bearer)", async () => {
		const rows = [
			makeVariantRow({ id: 10 }),
			makeVariantRow({ id: 11 }),
			makeVariantRow({ id: 12 }),
		]
		const userRow = { id: 99 }
		const db = makeMockDB([userRow, rows])
		const app = lyricsRoutes(makeEnv(db))
		const res = await app.handle(
			new Request("http://localhost/lyrics/variants/vid-A", {
				headers: { "x-key-id": "user-key" },
			})
		)
		const body = (await res.json()) as { data: Array<{ id: number; userVote: 1 | -1 | null }> }
		expect(res.status).toBe(200)
		expect(body.data.find((v) => v.id === 10)?.userVote).toBeNull()
		expect(body.data.find((v) => v.id === 11)?.userVote).toBeNull()
		expect(body.data.find((v) => v.id === 12)?.userVote).toBeNull()
	})

	it("hydrates userVote per row when a Bearer session token is sent", async () => {
		const rows = [makeVariantRow({ id: 21 }), makeVariantRow({ id: 22 })]
		const userRow = { id: 77 }
		const votesRows = [{ lyrics_id: 22, vote: 1 }]
		const sessionRecord = {
			value: JSON.stringify({
				keyId: "session-key",
				issuedAt: Math.floor(Date.now() / 1000),
				expiresAt: Math.floor(Date.now() / 1000) + 3600,
			}),
		}
		const cache = {
			async get(key: string) {
				if (key === "session:good-token") return sessionRecord.value
				return null
			},
			async put() {},
			async delete() {},
			async keys() {
				return []
			},
			async setNX() {
				return true
			},
		}
		const limiter = {
			async limit() {
				return { success: true }
			},
		}
		const env: Env = {
			DB: makeMockDB([userRow, rows, votesRows]) as unknown as Env["DB"],
			CACHE: cache as unknown as Env["CACHE"],
			RATE_LIMITER: limiter as unknown as Env["RATE_LIMITER"],
			READ_RATE_LIMITER: limiter as unknown as Env["READ_RATE_LIMITER"],
			CACHE_TTL_SECONDS: "300",
			DUMPS_ENABLED: false,
			DUMP_PUBLIC_BASE_URL: "",
			DUMP_DATABASE_URL: null,
			B2: null,
			CDN: null,
		}
		const app = lyricsRoutes(env)
		const res = await app.handle(
			new Request("http://localhost/lyrics/variants/vid-A", {
				headers: { authorization: "Bearer good-token" },
			})
		)
		const body = (await res.json()) as { data: Array<{ id: number; userVote: 1 | -1 | null }> }
		expect(res.status).toBe(200)
		expect(body.data.find((v) => v.id === 21)?.userVote).toBeNull()
		expect(body.data.find((v) => v.id === 22)?.userVote).toBe(1)
	})

	it("falls back to userVote null when the Bearer token is invalid", async () => {
		const rows = [makeVariantRow({ id: 31 })]
		const cache = {
			async get() {
				return null
			},
			async put() {},
			async delete() {},
			async keys() {
				return []
			},
			async setNX() {
				return true
			},
		}
		const limiter = {
			async limit() {
				return { success: true }
			},
		}
		const env: Env = {
			DB: makeMockDB([rows]) as unknown as Env["DB"],
			CACHE: cache as unknown as Env["CACHE"],
			RATE_LIMITER: limiter as unknown as Env["RATE_LIMITER"],
			READ_RATE_LIMITER: limiter as unknown as Env["READ_RATE_LIMITER"],
			CACHE_TTL_SECONDS: "300",
			DUMPS_ENABLED: false,
			DUMP_PUBLIC_BASE_URL: "",
			DUMP_DATABASE_URL: null,
			B2: null,
			CDN: null,
		}
		const app = lyricsRoutes(env)
		const res = await app.handle(
			new Request("http://localhost/lyrics/variants/vid-A", {
				headers: { authorization: "Bearer expired-token" },
			})
		)
		const body = (await res.json()) as { data: Array<{ id: number; userVote: 1 | -1 | null }> }
		expect(res.status).toBe(200)
		expect(body.data[0].userVote).toBeNull()
	})
})

const FORMAT_PARAM_INDEX = 10
const SYNC_TYPE_PARAM_INDEX = 12
const LYRICS_PARAM_INDEX = 9

function seedSubmitDB(keyId: string, publicJwk: JsonWebKey) {
	return makeMockDB([
		{ key_id: keyId, public_key: JSON.stringify(publicJwk), created_at: 0 },
		{ id: 7, key_id: keyId },
		{ count: 0 },
		null,
		{ fresh_until: null },
		{ id: 99 },
	])
}

async function submit(
	body: Record<string, unknown>
): Promise<{ res: Response; db: ReturnType<typeof makeMockDB> }> {
	const keyPair = await generateKeyPair()
	const publicJwk = await exportPublicJwk(keyPair)
	const keyId = await hashPublicKey(publicJwk)
	const db = seedSubmitDB(keyId, publicJwk)
	const env = makeEnv(db)
	const app = lyricsRoutes(env)
	const req = await buildSubmitRequest(keyPair, keyId, body)
	const res = await app.handle(req)
	return { res, db }
}

function findInsert(db: ReturnType<typeof makeMockDB>): DBCall | undefined {
	return db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))
}

describe("POST /lyrics/submit format override", () => {
	it("overrides plain claim with ttml when content is well-formed TTML", async () => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: RICHSYNC_TTML,
			format: "plain",
		})

		expect(res.status).toBe(201)
		const insert = findInsert(db)
		expect(insert).toBeDefined()
		expect(insert?.params[FORMAT_PARAM_INDEX]).toBe("ttml")
		expect(insert?.params[SYNC_TYPE_PARAM_INDEX]).toBe("richsync")
	})

	it("overrides plain claim with lrc when content has line tags", async () => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: "[00:01.00]Hello\n[00:03.00]World",
			format: "plain",
		})

		expect(res.status).toBe(201)
		const insert = findInsert(db)
		expect(insert?.params[FORMAT_PARAM_INDEX]).toBe("lrc")
		expect(insert?.params[SYNC_TYPE_PARAM_INDEX]).toBe("linesync")
	})

	it("overrides lrc claim with plain when content has no timestamps", async () => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: PLAIN_LRC,
			format: "lrc",
		})

		expect(res.status).toBe(201)
		const insert = findInsert(db)
		expect(insert?.params[FORMAT_PARAM_INDEX]).toBe("plain")
		expect(insert?.params[SYNC_TYPE_PARAM_INDEX]).toBe("plain")
	})

	it("re-derives syncType from the detected format, ignoring the claimed syncType", async () => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: "[00:01.00]Hello\n[00:03.00]World",
			format: "plain",
			syncType: "richsync",
		})

		expect(res.status).toBe(201)
		const insert = findInsert(db)
		expect(insert?.params[FORMAT_PARAM_INDEX]).toBe("lrc")
		expect(insert?.params[SYNC_TYPE_PARAM_INDEX]).toBe("linesync")
	})

	it("leaves matching ttml/richsync claim untouched", async () => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: RICHSYNC_TTML,
			format: "ttml",
			syncType: "richsync",
		})

		expect(res.status).toBe(201)
		const insert = findInsert(db)
		expect(insert?.params[FORMAT_PARAM_INDEX]).toBe("ttml")
		expect(insert?.params[SYNC_TYPE_PARAM_INDEX]).toBe("richsync")
	})

	it("rejects ttml claim with malformed content (no closing root) with 400", async () => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: "<tt><body><div><p>missing close",
			format: "ttml",
		})

		expect(res.status).toBe(400)
		const body = (await res.json()) as { success: boolean; error: string; code: string }
		expect(body.success).toBe(false)
		expect(body.code).toBe("TTML_MALFORMED")
		expect(findInsert(db)).toBeUndefined()
	})

	it("rejects ttml claim with prose content with 400", async () => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: "Just prose, no markup at all",
			format: "ttml",
		})

		expect(res.status).toBe(400)
		expect(findInsert(db)).toBeUndefined()
	})

	it("rejects ttml claim with LRC content with 400 (lying TTML claim)", async () => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: "[00:01.00]Hello\n[00:03.00]World",
			format: "ttml",
		})

		expect(res.status).toBe(400)
		expect(findInsert(db)).toBeUndefined()
	})

	it("still enforces size cap before sniffing", async () => {
		const huge = "x".repeat(6 * 1024 * 1024)
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: huge,
			format: "plain",
		})

		expect(res.status).toBe(400)
		const body = (await res.json()) as { error: string }
		expect(body.error).toMatch(/too large/i)
		expect(findInsert(db)).toBeUndefined()
	})

	it("overrides lrc claim with ttml when content is well-formed TTML", async () => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: RICHSYNC_TTML,
			format: "lrc",
		})

		expect(res.status).toBe(201)
		const insert = findInsert(db)
		expect(insert?.params[FORMAT_PARAM_INDEX]).toBe("ttml")
		expect(insert?.params[SYNC_TYPE_PARAM_INDEX]).toBe("richsync")
	})

	it("stores valid TTML with no timing as ttml/plain", async () => {
		const untimedTtml = "<tt><body><div><p>Hello world</p><p>Second line</p></div></body></tt>"
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: untimedTtml,
			format: "ttml",
		})

		expect(res.status).toBe(201)
		const insert = findInsert(db)
		expect(insert?.params[FORMAT_PARAM_INDEX]).toBe("ttml")
		expect(insert?.params[SYNC_TYPE_PARAM_INDEX]).toBe("plain")
	})

	it("treats empty-string syncType claim the same as omitted", async () => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: RICHSYNC_TTML,
			format: "ttml",
			syncType: "",
		})

		expect(res.status).toBe(201)
		const insert = findInsert(db)
		expect(insert?.params[FORMAT_PARAM_INDEX]).toBe("ttml")
		expect(insert?.params[SYNC_TYPE_PARAM_INDEX]).toBe("richsync")
	})

	it("classifies row-431 shape (TTML wrongly claimed plain) as ttml/richsync", async () => {
		const row431 =
			'<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">' +
			'<body><div><p begin="0:01.428" end="0:04.847">' +
			'<span begin="0:01.428" end="0:01.731">Whoa,</span></p></div></body></tt>'

		const { res, db } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "Gravity",
			artist: "IRyS",
			duration: 240,
			lyrics: row431,
			format: "plain",
		})

		expect(res.status).toBe(201)
		const insert = findInsert(db)
		expect(insert?.params[FORMAT_PARAM_INDEX]).toBe("ttml")
		expect(insert?.params[SYNC_TYPE_PARAM_INDEX]).toBe("richsync")
	})

	it("4xx submission responses carry code, error, and hint fields", async () => {
		const { res } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: "<tt><body><div><p>x",
			format: "ttml",
		})
		expect(res.status).toBe(400)
		const body = (await res.json()) as {
			success: boolean
			error: string
			code: string
			hint: string
		}
		expect(body.success).toBe(false)
		expect(typeof body.error).toBe("string")
		expect(body.code).toBe("TTML_MALFORMED")
		expect(typeof body.hint).toBe("string")
		expect(body.hint.length).toBeGreaterThan(40)
	})
})

describe("POST /lyrics/submit XML well-formedness", () => {
	const FAILURE_CLASSES = [
		"text-before-root",
		"code-fence",
		"trailing-junk",
		"two-documents",
		"control-char",
		"mismatched-tag",
		"half-written-tag",
		"escaped-quotes",
		"bare-ampersand",
		"corrupted-tag",
	]
	const submitTtml = (lyrics: string, format = "ttml") =>
		submit({ videoId: "HMeQT3FLJ3k", song: "S", artist: "A", duration: 240, lyrics, format })

	describe("regressions: failure classes found in stored lyrics", () => {
		for (const name of FAILURE_CLASSES) {
			it(`regression: rejects ${name} with TTML_MALFORMED and stores nothing`, async () => {
				const { res, db } = await submitTtml(readMalformedTtml(name))
				expect(res.status).toBe(400)
				const body = (await res.json()) as { code: string; error: string; hint: string }
				expect(body.code).toBe("TTML_MALFORMED")
				expect(body.error).toBe("Malformed TTML content")
				expect(body.hint).toMatch(/\(line \d+, column \d+\)/)
				expect(findInsert(db)).toBeUndefined()
			})
		}

		it("regression: names the fix in the hint for a code fence", async () => {
			const { res } = await submitTtml(readMalformedTtml("code-fence"))
			const body = (await res.json()) as { hint: string }
			expect(body.hint).toContain("code fence")
		})
	})

	describe("cross-field interactions", () => {
		it("rejects malformed TTML even when the submitter claims plain or lrc", async () => {
			for (const format of ["plain", "lrc"]) {
				const { res, db } = await submitTtml(readMalformedTtml("trailing-junk"), format)
				expect(res.status, format).toBe(400)
				expect(((await res.json()) as { code: string }).code).toBe("TTML_MALFORMED")
				expect(findInsert(db)).toBeUndefined()
			}
		})
	})

	describe("undeclared standard prefixes", () => {
		it("declares a missing standard prefix and stores the declared file", async () => {
			const { res, db } = await submitTtml(readMalformedTtml("unbound-prefix"))
			expect(res.status).toBe(201)
			const stored = await decompress(findInsert(db)?.params[LYRICS_PARAM_INDEX] as string)
			expect(stored).toContain('<tt xmlns:itunes="http://music.apple.com/lyric-ttml-internal"')
			expect(findXmlProblem(stored)).toBeNull()
		})

		it("still rejects a prefix with no standard namespace", async () => {
			const input = readMalformedTtml("unbound-prefix").replace("itunes:timing", "quick:timing")
			const { res, db } = await submitTtml(input)
			expect(res.status).toBe(400)
			expect(((await res.json()) as { hint: string }).hint).toContain('"quick:timing"')
			expect(findInsert(db)).toBeUndefined()
		})

		it("leaves a file that declares its prefixes byte for byte", async () => {
			const input = readRevisionFixture("amazing-grace.ttml")
			const { res, db } = await submitTtml(input)
			expect(res.status).toBe(201)
			expect(await decompress(findInsert(db)?.params[LYRICS_PARAM_INDEX] as string)).toBe(input)
		})
	})

	describe("well-formed input", () => {
		it("accepts a namespace name that is not a URI, as browsers do", async () => {
			const { res, db } = await submitTtml(readMalformedTtml("non-uri-namespace"))
			expect(res.status).toBe(201)
			expect(findInsert(db)?.params[FORMAT_PARAM_INDEX]).toBe("ttml")
		})

		it("still accepts plain text that merely mentions angle brackets", async () => {
			const { res } = await submitTtml("I said <hey> & walked away\nThen I came back", "plain")
			expect(res.status).toBe(201)
		})
	})
})

describe("POST /lyrics/submit formatted-TTML rejection", () => {
	it("rejects pretty-printed TTML with newlines between span siblings", async () => {
		const formatted =
			'<tt><body><div><p begin="0:00.0" end="0:02.0">\n  <span begin="0:00.0" end="0:01.0">Hello</span>\n  <span begin="0:01.0" end="0:02.0">world</span>\n</p></div></body></tt>'
		const { res, db } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: formatted,
			format: "ttml",
		})
		expect(res.status).toBe(400)
		const body = (await res.json()) as {
			success: boolean
			code: string
			error: string
			hint: string
		}
		expect(body.success).toBe(false)
		expect(body.code).toBe("TTML_FORMATTED")
		expect(body.error).toBe("Formatted TTML")
		expect(body.hint).toMatch(/line breaks/i)
		expect(db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))).toBeUndefined()
	})

	it("rejects row-69 shape with a trailing-whitespace-specific hint", async () => {
		const row69Like =
			'<tt><body><div><p begin="0:00.0" end="0:01.0">' +
			'<span begin="0:00.0" end="0:01.0">Focus </span>' +
			'<span begin="0:01.0" end="0:02.0">Aim</span>' +
			"</p></div></body></tt>"
		const { res } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: row69Like,
			format: "ttml",
		})
		expect(res.status).toBe(400)
		const body = (await res.json()) as { code: string; hint: string }
		expect(body.code).toBe("TTML_FORMATTED")
		expect(body.hint).toMatch(/end/i)
	})

	it("rejects leading-whitespace-in-span with a leading-specific hint", async () => {
		const leading =
			'<tt><body><div><p begin="0:00.0" end="0:02.0">' +
			'<span begin="0:00.0" end="0:01.0">Hello</span>' +
			'<span begin="0:01.0" end="0:02.0"> world</span>' +
			"</p></div></body></tt>"
		const { res } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: leading,
			format: "ttml",
		})
		expect(res.status).toBe(400)
		const body = (await res.json()) as { code: string; hint: string }
		expect(body.code).toBe("TTML_FORMATTED")
		expect(body.hint).toMatch(/start with/i)
	})

	it("accepts clean single-line word-synced TTML (regression guard)", async () => {
		const clean =
			"<tt><body><div>" +
			'<p begin="0:00.0" end="0:02.0">' +
			'<span begin="0:00.0" end="0:01.0">Hello</span> ' +
			'<span begin="0:01.0" end="0:02.0">world</span>' +
			"</p></div></body></tt>"
		const { res, db } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: clean,
			format: "ttml",
		})
		expect(res.status).toBe(201)
		expect(db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))).toBeDefined()
	})

	it("accepts TTML with newlines between <p> siblings (line-level pretty-print OK)", async () => {
		const lineLevel =
			"<tt><body><div>\n" +
			'<p begin="0:00.0" end="0:02.0"><span begin="0:00.0" end="0:01.0">Hi</span> <span begin="0:01.0" end="0:02.0">there</span></p>\n' +
			'<p begin="0:02.0" end="0:04.0"><span begin="0:02.0" end="0:03.0">More</span> <span begin="0:03.0" end="0:04.0">words</span></p>\n' +
			"</div></body></tt>"
		const { res } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: lineLevel,
			format: "ttml",
		})
		expect(res.status).toBe(201)
	})

	it("does not gate non-ttml submissions", async () => {
		const lrc = "[00:01.00]Hello\n[00:03.00]World"
		const { res } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: lrc,
			format: "lrc",
		})
		expect(res.status).toBe(201)
	})

	it("triggers on pretty-printed TTML content even when claim is plain", async () => {
		const formatted =
			'<tt><body><div><p begin="0:00.0" end="0:02.0">\n  <span begin="0:00.0" end="0:01.0">Hello</span>\n  <span begin="0:01.0" end="0:02.0">world</span>\n</p></div></body></tt>'
		const { res, db } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: formatted,
			format: "plain",
		})
		expect(res.status).toBe(400)
		const body = (await res.json()) as { code: string }
		expect(body.code).toBe("TTML_FORMATTED")
		expect(db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))).toBeUndefined()
	})

	it("prefers inter-span-newline hint over trailing-whitespace when both are present", async () => {
		const both =
			'<tt><body><div><p begin="0:00.0" end="0:02.0">\n' +
			'<span begin="0:00.0" end="0:01.0">Focus </span>\n' +
			'<span begin="0:01.0" end="0:02.0">Aim </span>\n' +
			"</p></div></body></tt>"
		const { res } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: both,
			format: "ttml",
		})
		expect(res.status).toBe(400)
		const body = (await res.json()) as { code: string; hint: string }
		expect(body.code).toBe("TTML_FORMATTED")
		expect(body.hint).toMatch(/line breaks/i)
	})

	it("rejects pretty-printed TTML carried in a format=plain claim with no DB write", async () => {
		const formatted =
			'<tt><body><div><p>\n<span begin="0:00.0" end="0:01.0">Hi</span>\n<span begin="0:01.0" end="0:02.0">there</span>\n</p></div></body></tt>'
		const { res, db } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: formatted,
			format: "plain",
		})
		expect(res.status).toBe(400)
		expect(db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))).toBeUndefined()
		expect(db.calls.find((c) => /UPDATE lyrics/i.test(c.sql))).toBeUndefined()
	})

	it("malformed-TTML gate fires before formatted-TTML gate when both would apply", async () => {
		const both =
			'<tt><body><div><p>\n<span begin="0:00.0" end="0:01.0">Hi</span>\n<span begin="0:01.0" end="0:02.0">there</span>\n</p></div></body>'
		const { res } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: both,
			format: "ttml",
		})
		expect(res.status).toBe(400)
		const body = (await res.json()) as { code: string }
		expect(body.code).toBe("TTML_MALFORMED")
	})

	it("rejects with the canonical TTML_FORMATTED error string", async () => {
		const formatted =
			'<tt><body><div><p>\n<span begin="0:00.0" end="0:01.0">Hi</span>\n<span begin="0:01.0" end="0:02.0">there</span>\n</p></div></body></tt>'
		const { res } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: formatted,
			format: "ttml",
		})
		const body = (await res.json()) as { error: string; hint: string; code: string }
		expect(body.code).toBe("TTML_FORMATTED")
		expect(body.error).toBe("Formatted TTML")
		expect(body.hint.length).toBeGreaterThan(40)
	})

	it("each reason returns a distinct, non-empty hint", async () => {
		const interSpan =
			'<tt><body><div><p>\n<span begin="0:00.0" end="0:01.0">a</span>\n<span begin="0:01.0" end="0:02.0">b</span>\n</p></div></body></tt>'
		const trailing =
			'<tt><body><div><p><span begin="0:00.0" end="0:01.0">a </span><span begin="0:01.0" end="0:02.0">b</span></p></div></body></tt>'
		const leading =
			'<tt><body><div><p><span begin="0:00.0" end="0:01.0">a</span><span begin="0:01.0" end="0:02.0"> b</span></p></div></body></tt>'

		const results = await Promise.all(
			[interSpan, trailing, leading].map((lyrics) =>
				submit({
					videoId: "HMeQT3FLJ3k",
					song: "S",
					artist: "A",
					duration: 100,
					lyrics,
					format: "ttml",
				})
			)
		)
		const hints = await Promise.all(
			results.map(({ res }) => res.json() as Promise<{ hint: string }>)
		)
		expect(new Set(hints.map((h) => h.hint)).size).toBe(3)
	})

	it("accepts adjacent-syllable spans without inter-span whitespace (regression guard)", async () => {
		const ttml =
			"<tt><body><div><p>" +
			'<span begin="0:00.0" end="0:00.5">Hel</span>' +
			'<span begin="0:00.5" end="0:01.0">lo</span>' +
			"</p></div></body></tt>"
		const { res } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: ttml,
			format: "ttml",
		})
		expect(res.status).toBe(201)
	})

	it("accepts background-span container with clean inner spans", async () => {
		const ttml =
			"<tt><body><div><p>" +
			'<span begin="0:00.0" end="0:01.0">Main</span> ' +
			'<span ttm:role="x-bg">' +
			'<span begin="0:00.5" end="0:01.0">bg</span>' +
			"</span>" +
			"</p></div></body></tt>"
		const { res } = await submit({
			videoId: "HMeQT3FLJ3k",
			song: "S",
			artist: "A",
			duration: 100,
			lyrics: ttml,
			format: "ttml",
		})
		expect(res.status).toBe(201)
	})
})

describe("POST /lyrics/submit album validation", () => {
	async function submitWithAlbum(album: unknown) {
		const keyPair = await generateKeyPair()
		const publicJwk = await exportPublicJwk(keyPair)
		const keyId = await hashPublicKey(publicJwk)
		const db = makeMockDB([
			{ key_id: keyId, public_key: JSON.stringify(publicJwk), created_at: 0 },
			{ id: 7, key_id: keyId },
			{ count: 0 },
			null,
			{ fresh_until: null },
			{ id: 99 },
		])
		const app = lyricsRoutes(makeEnv(db))
		const req = await buildSubmitRequest(keyPair, keyId, {
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			album,
			duration: 200,
			lyrics: RICHSYNC_TTML,
			format: "ttml",
		})
		const res = await app.handle(req)
		const insert = db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))
		return { res, insert }
	}

	it("stores a normal album, trimmed", async () => {
		const { res, insert } = await submitWithAlbum("  After Hours  ")
		expect(res.status).toBe(201)
		expect(insert?.params[3]).toBe("After Hours")
	})

	it("accepts accents, CJK and emoji", async () => {
		const { res, insert } = await submitWithAlbum("Café 東京 🌙")
		expect(res.status).toBe(201)
		expect(insert?.params[3]).toBe("Café 東京 🌙")
	})

	describe("edge cases", () => {
		it("accepts an album at exactly the length limit", async () => {
			const album = "x".repeat(config.validation.album.maxLength)
			const { res } = await submitWithAlbum(album)
			expect(res.status).toBe(201)
		})

		it("stores a blank album as no album", async () => {
			const { res, insert } = await submitWithAlbum("   ")
			expect(res.status).toBe(201)
			expect(insert?.params[3]).toBeNull()
		})
	})

	describe("error paths", () => {
		it("regression: rejects an album with a line break and stores nothing", async () => {
			const { res, insert } = await submitWithAlbum("Hymns\n+[00:12.00] fake line")
			expect(res.status).toBe(400)
			const body = (await res.json()) as { code: string; hint: string }
			expect(body.code).toBe("INVALID_PAYLOAD")
			expect(body.hint).toBe(
				`Album names must be a single line of up to ${config.validation.album.maxLength} characters.`
			)
			expect(insert).toBeUndefined()
		})

		it("rejects an album with a Unicode line separator", async () => {
			const { res, insert } = await submitWithAlbum("Hymns\u2028fake line")
			expect(res.status).toBe(400)
			expect(insert).toBeUndefined()
		})

		it("rejects an album with a tab", async () => {
			const { res } = await submitWithAlbum("Hymns\tof Grace")
			expect(res.status).toBe(400)
		})

		it("rejects an album over the length limit and stores nothing", async () => {
			const { res, insert } = await submitWithAlbum(
				"x".repeat(config.validation.album.maxLength + 1)
			)
			expect(res.status).toBe(400)
			expect(((await res.json()) as { code: string }).code).toBe("INVALID_PAYLOAD")
			expect(insert).toBeUndefined()
		})
	})
})

describe("POST /lyrics/submit identifier validation", () => {
	const VIDEO_ID_PARAM_INDEX = 0
	const ISRC_PARAM_INDEX = 4
	const submitWith = (fields: Record<string, unknown>) =>
		submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: RICHSYNC_TTML,
			format: "ttml",
			...fields,
		})
	const errorOf = async (res: Response) =>
		(await res.json()) as { code: string; error: string; hint?: string }

	it("stores the video id read from a pasted YouTube Music link", async () => {
		const { res, db } = await submitWith({
			videoId: "https://music.youtube.com/watch?v=9yfrVqCcrS0&si=cQ3SU5WVYjJvKbhq",
		})
		expect(res.status).toBe(201)
		expect(findInsert(db)?.params[VIDEO_ID_PARAM_INDEX]).toBe("9yfrVqCcrS0")
	})

	it("stores an ISRC in canonical form", async () => {
		const { res, db } = await submitWith({ isrc: "us-2s7-04-65012" })
		expect(res.status).toBe(201)
		expect(findInsert(db)?.params[ISRC_PARAM_INDEX]).toBe("US2S70465012")
	})

	describe("edge cases", () => {
		it("stores a blank ISRC as no ISRC", async () => {
			const { res, db } = await submitWith({ isrc: "   " })
			expect(res.status).toBe(201)
			expect(findInsert(db)?.params[ISRC_PARAM_INDEX]).toBeNull()
		})
	})

	describe("error paths", () => {
		it("regression: rejects a video id that is not a YouTube id and stores nothing", async () => {
			for (const videoId of ["local-file", "e.d  rt", "t7AcyLcqkIWx6a23"]) {
				const { res, db } = await submitWith({ videoId })
				expect(res.status, videoId).toBe(400)
				const body = await errorOf(res)
				expect(body.code).toBe("INVALID_PAYLOAD")
				expect(body.error).toBe("Invalid video ID")
				expect(body.hint).toBe(VIDEO_ID_HINT)
				expect(findInsert(db)).toBeUndefined()
			}
		})

		it("regression: rejects an ISRC field holding lyrics or a link and stores nothing", async () => {
			for (const isrc of [
				RICHSYNC_TTML,
				"https://open.spotify.com/track/2kD5bGkc4Inh6Uel6wfRK8",
				"love",
			]) {
				const { res, db } = await submitWith({ isrc })
				expect(res.status).toBe(400)
				const body = await errorOf(res)
				expect(body.code).toBe("INVALID_PAYLOAD")
				expect(body.error).toBe("Invalid ISRC")
				expect(body.hint).toBe(ISRC_HINT)
				expect(findInsert(db)).toBeUndefined()
			}
		})

		it("rejects a non-string ISRC", async () => {
			const { res } = await submitWith({ isrc: 12345 })
			expect(res.status).toBe(400)
		})
	})
})

describe("POST /lyrics/submit language normalization", () => {
	const LANGUAGE_PARAM_INDEX = 11
	const LANGUAGE_SOURCE_PARAM_INDEX = 15
	const submitWithLanguage = async (language: unknown) => {
		const { res, db } = await submit({
			videoId: "dQw4w9WgXcQ",
			song: "Song",
			artist: "Artist",
			duration: 200,
			lyrics: "[00:01.00]Hello darkness my old friend\n[00:03.00]I've come to talk with you again",
			format: "lrc",
			language,
		})
		const params = findInsert(db)?.params
		return {
			status: res.status,
			language: params?.[LANGUAGE_PARAM_INDEX],
			source: params?.[LANGUAGE_SOURCE_PARAM_INDEX],
		}
	}

	it("stores a curated language as the submitter's", async () => {
		expect(await submitWithLanguage("hi")).toEqual({
			status: 201,
			language: "hi",
			source: "submitter",
		})
	})

	it("stores a self-serve language outside the curated list", async () => {
		expect(await submitWithLanguage("bgc")).toEqual({
			status: 201,
			language: "bgc",
			source: "submitter",
		})
	})

	describe("edge cases", () => {
		it("trims surrounding whitespace", async () => {
			expect((await submitWithLanguage("  bgc ")).language).toBe("bgc")
		})

		for (const [tag, stored] of [
			["en-US", "en"],
			["ja-JP", "ja"],
			["EN", "en"],
			["zh-TW", "zh-Hant"],
			["zh-Hant-HK", "zh-Hant"],
			["zh-CN", "zh"],
			["iw", "he"],
			["cmn", "zh"],
			["nb", "no"],
			["bgc-IN", "bgc"],
		]) {
			it(`normalizes ${tag} to ${stored}`, async () => {
				expect(await submitWithLanguage(tag)).toEqual({
					status: 201,
					language: stored,
					source: "submitter",
				})
			})
		}
	})

	describe("error paths", () => {
		for (const tag of ["   ", "xx", "und", "ja-Latn", "not a language", "x".repeat(300)]) {
			it(`falls back to detection for ${JSON.stringify(tag.slice(0, 20))}`, async () => {
				const result = await submitWithLanguage(tag)
				expect(result.status).toBe(201)
				expect(result.source).toBe("detector")
				expect(result.language).toBe("en")
			})
		}
	})
})

function sessionCache(token: string, keyId: string) {
	const issuedAt = Math.floor(Date.now() / 1000)
	return makeMockCache({
		[`session:${token}`]: JSON.stringify({ keyId, issuedAt, expiresAt: issuedAt + 600 }),
	})
}

const BEARER_KEY_ID = "k".repeat(64)

describe("POST /lyrics/submit bearer path", () => {
	const submitBody = {
		videoId: "dQw4w9WgXcQ",
		song: "Song",
		artist: "Artist",
		duration: 200,
		lyrics: RICHSYNC_TTML,
		format: "ttml",
	}

	it("creates the lyric for the session user", async () => {
		const db = makeMockDB([
			{ id: 7 }, // lyrics derive user lookup
			{ id: 7, key_id: BEARER_KEY_ID }, // getOrCreateUser
			{ count: 0 },
			null,
			{ fresh_until: null },
			{ id: 99 },
		])
		const app = lyricsRoutes(makeEnv(db, sessionCache("tok", BEARER_KEY_ID)))

		const res = await app.handle(
			new Request("http://localhost/lyrics/submit", {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer tok" },
				body: JSON.stringify(submitBody),
			})
		)

		expect(res.status).toBe(201)
		const insertCall = db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))
		expect(insertCall).toBeDefined()
		expect(insertCall?.params).toContain(7)
	})

	it("rejects an unknown session token with AUTH_REQUIRED", async () => {
		const db = makeMockDB()
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(
			new Request("http://localhost/lyrics/submit", {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer nope" },
				body: JSON.stringify(submitBody),
			})
		)

		expect(res.status).toBe(401)
		const body = (await res.json()) as { code: string }
		expect(body.code).toBe("AUTH_REQUIRED")
		expect(db.calls.find((c) => /INSERT INTO lyrics/i.test(c.sql))).toBeUndefined()
	})
})

describe("DELETE /lyrics/:id bearer path", () => {
	function bodilessDelete(token: string | null) {
		return new Request("http://localhost/lyrics/5", {
			method: "DELETE",
			headers: token ? { authorization: `Bearer ${token}` } : {},
		})
	}

	it("reaches the ownership check for the session user without a body or content-type", async () => {
		const db = makeMockDB([
			{ id: 7 },
			{ id: 7, key_id: BEARER_KEY_ID },
			{
				id: 5,
				video_id: "v",
				submitter_id: 8,
				deleted_at: null,
				vote_count: 0,
				effective_score: 0,
			},
		])
		const app = lyricsRoutes(makeEnv(db, sessionCache("tok", BEARER_KEY_ID)))

		const res = await app.handle(bodilessDelete("tok"))

		expect(res.status).toBe(403)
		const body = (await res.json()) as { code: string }
		expect(body.code).toBe("NOT_OWNER")
	})

	describe("error paths", () => {
		it("rejects a bodiless delete with no session", async () => {
			const app = lyricsRoutes(makeEnv(makeMockDB()))

			const res = await app.handle(bodilessDelete(null))

			expect(res.status).toBe(401)
		})
	})
})

describe("GET /lyrics/mine revision status", () => {
	function mineRequest() {
		return new Request("http://localhost/lyrics/mine", { headers: { "x-key-id": "user-key" } })
	}

	it("attaches each lyric's revision bar from one batched query", async () => {
		const rows = [makeFeedRow({ id: 1 }), makeFeedRow({ id: 2, created_at: 1700000500 })]
		const db = makeMockDB([
			{ id: 42 },
			rows,
			[],
			[
				{
					lyrics_id: 1,
					rev_no: 3,
					updated_at: 1700001000,
					count: 4,
					pending_rev_no: 4,
					pending_reason: "text_drift",
					pending_text_drift: 0.4,
					pending_timing_drift: 0.1,
					rejected_rev_no: null,
					review_note: null,
				},
			],
		])
		const app = lyricsRoutes(makeEnv(db))

		const res = await app.handle(mineRequest())
		const body = (await res.json()) as { data: { id: number; revision: unknown }[] }

		expect(res.status).toBe(200)
		expect(body.data[0].revision).toEqual({
			revNo: 3,
			count: 4,
			pending: { revNo: 4, pendingReason: "text_drift", textDrift: 0.4, timingDrift: 0.1 },
			lastRejected: null,
			updatedAt: 1700001000,
		})
		const revisionCalls = db.calls.filter((c) =>
			/FROM lyric_revisions|JOIN lyric_revisions/.test(c.sql)
		)
		expect(revisionCalls).toHaveLength(1)
		expect(revisionCalls[0].params).toEqual([[1, 2]])
	})

	describe("edge cases", () => {
		it("falls back to a first-revision bar for a lyric with no revision row", async () => {
			const db = makeMockDB([{ id: 42 }, [makeFeedRow({ id: 2, created_at: 1700000500 })], [], []])
			const app = lyricsRoutes(makeEnv(db))

			const res = await app.handle(mineRequest())
			const body = (await res.json()) as { data: { revision: unknown }[] }

			expect(body.data[0].revision).toEqual({
				revNo: 1,
				count: 1,
				pending: null,
				lastRejected: null,
				updatedAt: 1700000500,
			})
		})
	})
})
