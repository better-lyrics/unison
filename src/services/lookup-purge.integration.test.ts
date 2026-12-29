import { randomUUID } from "node:crypto"
import { config } from "@/config"
import { setBanned } from "@/db/bans"
import { addCommittee } from "@/db/committee"
import { castFlagVote, lapseUnqualifiedCases } from "@/db/flags"
import { softDeleteLyrics, submitLyrics } from "@/db/lyrics"
import { castVote, createProposal } from "@/db/metadata-proposals"
import { TTML_REPAIR_DELETION_REASON, revertTtmlRepairs } from "@/db/ttml-repair"
import { linkVideoForOwner } from "@/db/video-links"
import { releaseFreshUploads } from "@/jobs/release-fresh-uploads"
import { recalculateScore, updateScores } from "@/jobs/score-updater"
import { adminRoutes } from "@/routes/admin"
import { councilRoutes } from "@/routes/council"
import { settleFlagVote } from "@/routes/flag-vote"
import { lyricsRoutes } from "@/routes/lyrics"
import { LookupPurge } from "@/services/lookup-purge"
import { approveRevision, saveRevision } from "@/services/lyric-revisions"
import {
	type IntegrationDb,
	describeIntegration,
	openIntegrationDb,
	seedCouncilMember,
	seedSession,
	seedUser,
	wipeRevisionData,
} from "@/test/integration-harness"
import type { LyricsSubmission } from "@/types"
import { ALL_MISSES_TAG } from "@/utils/lookup-miss"
import Redis from "ioredis"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const ZONES = ["a".repeat(32), "b".repeat(32)]
const SUBMITTER = "c1".repeat(32)
const HOME = "v=lkW3jsz0Gnc"
const LINKED = "v=dvgZkm1xWPE"
const TITLE = "song=Paper%20Lanterns%20(Official%20Video)&artist=Mira%20Vale"
const ISRC = "isrc=us-2s7-04-65012"
const EVERY_LOOKUP = [HOME, TITLE, ISRC]

const LANTERNS: LyricsSubmission = {
	videoId: "lkW3jsz0Gnc",
	song: "Paper Lanterns",
	artist: "Mira Vale",
	isrc: "US2S70465012",
	duration: 200,
	lyrics: "[00:01.00]lanterns drift along the river\n[00:05.00]we watched them fade to grey",
	format: "lrc",
	syncType: "linesync",
	language: "en",
}

interface PurgeCall {
	zone: string
	tags: string[]
}

describeIntegration("lookup miss purge (integration)", () => {
	const redisUrl = process.env.INTEGRATION_REDIS_URL ?? process.env.REDIS_URL
	const keys: [string, string] = [`test:${randomUUID()}:pending`, `test:${randomUUID()}:hold`]
	let db: IntegrationDb
	let redis: Redis
	let queue: LookupPurge
	let submitter: number
	let calls: PurgeCall[]
	let answer: () => Response | Promise<Response>

	const newQueue = () => new LookupPurge(redis, db.env.DB, { token: "t", zones: ZONES }, keys)

	const flushNow = async (target = queue) => {
		await redis.del(keys[1])
		await target.flush()
	}

	const makeRepeatsDue = async () => {
		const entries = await redis.zrange(keys[0], 0, -1)
		for (const entry of entries) await redis.zadd(keys[0], 0, entry)
	}

	const lookup = async (query: string) => {
		const res = await lyricsRoutes(db.env).handle(new Request(`http://localhost/lyrics?${query}`))
		const tags = (res.headers.get("cache-tag") ?? "").split(",")
		return { status: res.status, tags: tags.filter((tag) => tag && tag !== ALL_MISSES_TAG) }
	}

	beforeAll(async () => {
		if (!redisUrl) throw new Error("INTEGRATION_REDIS_URL or REDIS_URL is required")
		redis = new Redis(redisUrl)
		db = await openIntegrationDb()
	})

	beforeEach(async () => {
		await wipeRevisionData(db)
		queue = newQueue()
		db.env.LOOKUP_PURGE = queue
		db.env.ADMIN_SECRET = "admin-secret"
		submitter = await seedUser(db, SUBMITTER)
		calls = []
		answer = () => Response.json({ success: true })
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			calls.push({ zone: url.split("/").at(-2) ?? "", tags: JSON.parse(String(init.body)).tags })
			return answer()
		})
	})

	afterEach(async () => {
		vi.unstubAllGlobals()
		await queue.drain()
		await redis.del(...keys)
	})

	afterAll(async () => {
		redis.disconnect()
		await wipeRevisionData(db)
		await db.pool.end()
	})

	describe("every way a lyric becomes findable purges the lookups it now answers", () => {
		const hide = (id: number) =>
			db.pool.query("UPDATE lyrics SET vote_hidden_since = 1700000000 WHERE id = $1", [id])

		const openCase = (id: number) =>
			db.pool.query("INSERT INTO report_cases (lyrics_id, source) VALUES ($1, 'reports')", [id])

		const seedFreshKey = async (keyId: string) => {
			const id = await seedUser(db, keyId)
			await db.pool.query(
				"UPDATE users SET created_at = EXTRACT(EPOCH FROM NOW())::INTEGER - 60 WHERE id = $1",
				[id]
			)
			return id
		}

		const submit = async (by = submitter, changes: Partial<LyricsSubmission> = {}) =>
			(await submitLyrics(db.env, { ...LANTERNS, ...changes }, by)).id

		const admin = async (path: string, body: unknown) => {
			const res = await adminRoutes(db.env).handle(
				new Request(`http://localhost/admin${path}`, {
					method: "POST",
					headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
					body: JSON.stringify(body),
				})
			)
			expect(res.status).toBe(200)
			return (await res.json()) as { data: { migrationId: number } }
		}

		const OLD_KEY = "c5".repeat(32)
		const NEW_KEY = "c6".repeat(32)

		const previewMigration = async () => {
			await seedUser(db, OLD_KEY)
			const { data } = await admin("/migrations/preview", { oldKey: OLD_KEY, newKey: NEW_KEY })
			return data.migrationId
		}

		type Act = () => Promise<unknown>
		const paths: Record<string, { lookups: string[]; arrange: () => Promise<Act> }> = {
			submit: { lookups: EVERY_LOOKUP, arrange: async () => () => submit() },
			"video link": {
				lookups: [LINKED],
				arrange: async () => {
					const id = await submit()
					return () =>
						linkVideoForOwner(db.env, id, submitter, "dvgZkm1xWPE", {
							search: async () => [],
							getDuration: async () => 200,
						})
				},
			},
			"fresh upload release": {
				lookups: EVERY_LOOKUP,
				arrange: async () => {
					const fresh = await seedFreshKey("c2".repeat(32))
					await submit(fresh)
					return async () => {
						await db.pool.query("UPDATE users SET created_at = created_at - $2 WHERE id = $1", [
							fresh,
							config.freshKey.holdSec,
						])
						await db.pool.query("UPDATE lyrics SET created_at = created_at - $1", [
							config.freshKey.holdSec,
						])
						await releaseFreshUploads(db.env)
					}
				},
			},
			"held uploader joins the council": {
				lookups: EVERY_LOOKUP,
				arrange: async () => {
					const fresh = await seedFreshKey("c3".repeat(32))
					await submit(fresh)
					return () => addCommittee(db.env, fresh, { actorId: null, source: "admin" })
				},
			},
			unban: {
				lookups: EVERY_LOOKUP,
				arrange: async () => {
					await submit()
					await setBanned(db.env, SUBMITTER, true)
					return () => setBanned(db.env, SUBMITTER, false)
				},
			},
			"report case kept": {
				lookups: EVERY_LOOKUP,
				arrange: async () => {
					const id = await submit()
					await openCase(id)
					const member = await seedCouncilMember(db, "c4".repeat(32))
					return async () => {
						const { rows } = await db.pool.query<{ id: number }>("SELECT id FROM report_cases")
						const vote = await castFlagVote(db.env, rows[0].id, member, false, null, "web")
						if (!vote.ok) throw new Error(vote.reason)
						await settleFlagVote(db.env, vote)
					}
				},
			},
			"report case lapsed": {
				lookups: EVERY_LOOKUP,
				arrange: async () => {
					await openCase(await submit())
					return () => lapseUnqualifiedCases(db.env)
				},
			},
			"vote hide lifted by a recalculation": {
				lookups: EVERY_LOOKUP,
				arrange: async () => {
					const id = await submit()
					await hide(id)
					return () => recalculateScore(db.env, id)
				},
			},
			"vote hide lifted by the score job": {
				lookups: EVERY_LOOKUP,
				arrange: async () => {
					await hide(await submit())
					return () => updateScores(db.env)
				},
			},
			undelete: {
				lookups: EVERY_LOOKUP,
				arrange: async () => {
					const id = await submit()
					await softDeleteLyrics(db.env, id, submitter, "system", TTML_REPAIR_DELETION_REASON)
					return () => revertTtmlRepairs(db.env, [{ kind: "delete", lyricsId: id }])
				},
			},
			"council details rewrite": {
				lookups: [TITLE],
				arrange: async () => {
					const id = await submit(submitter, { song: "Paper Lantrens" })
					const members = []
					for (const [i, key] of ["d1", "d2", "d3"].entries()) {
						members.push(await seedCouncilMember(db, key.repeat(32)))
						seedSession(db, `member-${i}`, key.repeat(32))
					}
					const proposal = await createProposal(db.env, members[0], {
						videoId: LANTERNS.videoId,
						lyricsId: id,
						song: LANTERNS.song,
						artist: LANTERNS.artist,
						album: null,
					})
					if (!proposal.ok) throw new Error(proposal.reason)
					await castVote(db.env, proposal.id, members[1], true, null)
					return () =>
						councilRoutes(db.env).handle(
							new Request(`http://localhost/committee/metadata/${proposal.id}/vote`, {
								method: "POST",
								headers: { authorization: "Bearer member-2", "content-type": "application/json" },
								body: JSON.stringify({ approve: true }),
							})
						)
				},
			},
			"edit that adds an ISRC": {
				lookups: [ISRC],
				arrange: async () => {
					const id = await submit(submitter, { isrc: undefined })
					return () =>
						saveRevision(db.env, id, submitter, {
							lyrics: LANTERNS.lyrics,
							format: LANTERNS.format,
							isrc: LANTERNS.isrc,
						})
				},
			},
			"approved suggestion that adds an ISRC": {
				lookups: [ISRC],
				arrange: async () => {
					const id = await submit(submitter, { isrc: undefined })
					const editor = await seedUser(db, "d4".repeat(32))
					await submit(editor, { videoId: "Ugr4KKK_SqY", song: "Harbour", isrc: undefined })
					const saved = await saveRevision(db.env, id, editor, {
						lyrics: LANTERNS.lyrics,
						format: LANTERNS.format,
						isrc: LANTERNS.isrc,
					})
					if (!saved.ok) throw new Error(saved.reason)
					return () => approveRevision(db.env, id, saved.revision.id, submitter, "web")
				},
			},
			"held uploads move to an older account": {
				lookups: EVERY_LOOKUP,
				arrange: async () => {
					await submit(await seedFreshKey(NEW_KEY))
					const id = await previewMigration()
					return () => admin(`/migrations/${id}/commit`, {})
				},
			},
			"migration undo gives lyrics back to a key that is not banned": {
				lookups: EVERY_LOOKUP,
				arrange: async () => {
					await submit(await seedUser(db, NEW_KEY))
					const id = await previewMigration()
					await admin(`/migrations/${id}/commit`, {})
					await setBanned(db.env, NEW_KEY, true)
					return () => admin(`/migrations/${id}/undo`, {})
				},
			},
		}

		it.each(Object.entries(paths))("%s", async (_name, { lookups, arrange }) => {
			const act = await arrange()
			await queue.drain()
			await redis.del(...keys)

			const misses = []
			for (const query of lookups) misses.push(await lookup(query))
			expect(misses.map((m) => m.status)).toEqual(lookups.map(() => 404))

			await act()
			await flushNow()

			for (const [i, query] of lookups.entries()) {
				expect((await lookup(query)).status, query).toBe(200)
				for (const zone of ZONES) {
					const purged = calls.filter((c) => c.zone === zone).flatMap((c) => c.tags)
					expect(
						misses[i].tags.some((tag) => purged.includes(tag)),
						`${query} in ${zone[0]}`
					).toBe(true)
				}
			}
		})
	})

	describe("queue", () => {
		it("purges a change once now and once later, however many replicas flush", async () => {
			await submitLyrics(db.env, LANTERNS, submitter)
			await queue.drain()
			const replica = newQueue()

			await Promise.all([queue.flush(), replica.flush()])
			await flushNow(replica)
			expect(calls.map((c) => c.zone).sort()).toEqual(ZONES)

			await makeRepeatsDue()
			await redis.del(keys[1])
			await Promise.all([queue.flush(), replica.flush()])
			expect(calls).toHaveLength(2 * ZONES.length)
			expect(await redis.zcard(keys[0])).toBe(0)
		})

		it("keeps a rejected purge for another replica and waits as long as Cloudflare asks", async () => {
			await submitLyrics(db.env, LANTERNS, submitter)
			answer = () => new Response(null, { status: 429, headers: { "retry-after": "90" } })
			await flushNow()
			expect(await redis.pttl(keys[1])).toBeGreaterThan(80_000)
			const refused = calls[0].tags

			calls = []
			answer = () => Response.json({ success: true })
			await flushNow(newQueue())
			expect(calls.map((c) => c.tags)).toEqual([refused, refused])
		})

		it("keeps a lyric that is queued again while its purge is in flight", async () => {
			const { id } = await submitLyrics(db.env, LANTERNS, submitter)
			answer = async () => {
				queue.enqueue([id])
				await queue.drain()
				return Response.json({ success: true })
			}
			await flushNow()

			calls = []
			await flushNow()
			expect(calls).toHaveLength(ZONES.length)
		})

		it("keeps lyrics in memory while Redis is down", async () => {
			const { id } = await submitLyrics({ ...db.env, LOOKUP_PURGE: null }, LANTERNS, submitter)
			const zadd = vi.spyOn(redis, "zadd").mockRejectedValueOnce(new Error("ECONNRESET"))
			queue.enqueue([id])
			await queue.drain()
			zadd.mockRestore()

			await flushNow()
			expect(calls).toHaveLength(ZONES.length)
		})

		it("clears every miss with one request per zone when too many lyrics change at once", async () => {
			const { rows } = await db.pool.query<{ id: number }>(
				`INSERT INTO lyrics (video_id, song, artist, duration, song_norm, artist_norm, lyrics,
					format, sync_type, submitter_id)
				SELECT 'bulk' || lpad(n::text, 7, '0'), 'Song ' || n, 'Mira Vale', 200, 'song ' || n,
					'mira vale', 'x', 'plain', 'plain', $1
				FROM generate_series(1, $2) n RETURNING id`,
				[submitter, 320]
			)
			queue.enqueue(rows.map((r) => r.id))
			await flushNow()
			expect(calls).toHaveLength(ZONES.length)
			expect(calls[0].tags).toEqual([ALL_MISSES_TAG])
		})
	})
})
