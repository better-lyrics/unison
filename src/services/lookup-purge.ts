import { config } from "@/config"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import type { LyricsRow } from "@/types"
import { ALL_MISSES_TAG, lyricTags } from "@/utils/lookup-miss"
import type Redis from "ioredis"

const log = new Logger("lookup-purge")

const {
	api,
	tickMs,
	repeatAfterMs,
	requestGapMs,
	maxBackoffMs,
	timeoutMs,
	leaseMs,
	entriesPerFlush,
	tagsPerRequest,
} = config.lookupMisses.purge

const LYRIC = "lyric:"
const SUBMITTER = "submitter:"
const REPEAT = "repeat:"

// Takes every due entry and the hold in one step, so one replica at a time purges.
const CLAIM = `
if redis.call("EXISTS", KEYS[2]) == 1 then return {} end
local due = redis.call("ZRANGEBYSCORE", KEYS[1], "-inf", ARGV[1], "LIMIT", 0, ARGV[4])
if #due == 0 then return due end
redis.call("SET", KEYS[2], "1", "PX", ARGV[3])
for _, entry in ipairs(due) do redis.call("ZADD", KEYS[1], ARGV[2], entry) end
return due
`

// An entry queued again during the purge has a new score, so it stays.
const SETTLE = `
redis.call("SET", KEYS[2], "1", "PX", ARGV[4])
for i = 5, #ARGV do
	if tonumber(redis.call("ZSCORE", KEYS[1], ARGV[i]) or -1) == tonumber(ARGV[1]) then
		if ARGV[2] == "done" then redis.call("ZREM", KEYS[1], ARGV[i])
		else redis.call("ZADD", KEYS[1], ARGV[3], ARGV[i]) end
	end
end
`

export interface PurgeTarget {
	token: string
	zones: string[]
}

class PurgeRejected extends Error {
	constructor(
		status: number,
		readonly retryAfterMs: number
	) {
		super(`purge rejected with status ${status}`)
	}
}

/**
 * Clears cached lookup misses at Cloudflare for lyrics that just became findable. Each lyric is
 * purged twice, because a lookup that read the database before the change can be cached after the
 * first purge.
 */
export class LookupPurge {
	private unsaved = new Set<string>()
	private saving: Promise<void> = Promise.resolve()
	private failures = 0

	constructor(
		private readonly redis: Redis,
		private readonly db: D1Compat,
		private readonly target: PurgeTarget,
		private readonly keys: [pending: string, hold: string] = [
			"lookup-purge:pending",
			"lookup-purge:hold",
		]
	) {}

	enqueue(lyricsIds: readonly number[]): void {
		this.add(lyricsIds.map((id) => `${LYRIC}${id}`))
	}

	enqueueSubmitters(keyIds: readonly string[]): void {
		this.add(keyIds.map((keyId) => `${SUBMITTER}${keyId}`))
	}

	private add(entries: string[]): void {
		if (entries.length === 0) return
		for (const entry of entries) this.unsaved.add(entry)
		void this.drain()
	}

	/** Resolves once every queued entry is in Redis, or the write failed and waits for the next tick. */
	drain(): Promise<void> {
		this.saving = this.saving.then(() => this.save())
		return this.saving
	}

	private async save(): Promise<void> {
		if (this.unsaved.size === 0) return
		const entries = [...this.unsaved]
		this.unsaved = new Set()
		const now = Date.now()
		try {
			while (entries.length > 0) {
				const batch = entries.slice(-entriesPerFlush)
				await this.redis.zadd(
					this.keys[0],
					...batch.flatMap((entry) => [now, entry, now + repeatAfterMs, `${REPEAT}${entry}`])
				)
				entries.length -= batch.length
			}
		} catch (err) {
			for (const entry of entries) this.unsaved.add(entry)
			log.warn("queue write failed", { entries: entries.length, error: (err as Error).message })
		}
	}

	async flush(): Promise<void> {
		await this.drain()
		const lease = Date.now() + leaseMs
		const entries = (await this.redis.eval(
			CLAIM,
			2,
			...this.keys,
			Date.now(),
			lease,
			leaseMs,
			entriesPerFlush
		)) as string[]
		if (entries.length === 0) return

		const changes = new Set(entries.map((entry) => entry.replace(REPEAT, "")))
		let outcome: "done" | "retry" = "done"
		let holdMs = this.target.zones.length * requestGapMs
		try {
			const tags = await this.tagsOf([...changes])
			await this.purge(tags)
			this.failures = 0
			log.info("lookup misses purged", { changes: changes.size, tags: tags.length })
		} catch (err) {
			outcome = "retry"
			const retryAfterMs = err instanceof PurgeRejected ? err.retryAfterMs : 0
			holdMs = Math.max(Math.min(holdMs * 2 ** this.failures, maxBackoffMs), retryAfterMs)
			this.failures++
			log.error("lookup miss purge failed", {
				changes: changes.size,
				retryInMs: holdMs,
				error: (err as Error).message,
			})
		}
		await this.redis.eval(SETTLE, 2, ...this.keys, lease, outcome, Date.now(), holdMs, ...entries)
	}

	private async tagsOf(changes: string[]): Promise<string[]> {
		const named = (prefix: string) =>
			changes.filter((c) => c.startsWith(prefix)).map((c) => c.slice(prefix.length))
		const { results } = await this.db
			.prepare(
				`WITH changed AS (
					SELECT id, video_id, song_norm, isrc FROM lyrics WHERE id = ANY(?::int[])
					UNION
					SELECT l.id, l.video_id, l.song_norm, l.isrc
					FROM lyrics l JOIN users u ON u.id = l.submitter_id
					WHERE u.key_id = ANY(?::text[]) AND l.deleted_at IS NULL
				)
				SELECT video_id, song_norm, isrc FROM changed
				UNION
				SELECT link.video_id, c.song_norm, c.isrc
				FROM lyrics_video_ids link JOIN changed c ON c.id = link.lyrics_id`
			)
			.bind(named(LYRIC), named(SUBMITTER))
			.all<Pick<LyricsRow, "video_id" | "song_norm" | "isrc">>()
		return [...new Set(results.flatMap(lyricTags))]
	}

	private async purge(tags: string[]): Promise<void> {
		if (tags.length === 0) return
		const batch = tags.length > tagsPerRequest ? [ALL_MISSES_TAG] : tags
		const outcomes = await Promise.allSettled(
			this.target.zones.map((zone) => this.request(zone, batch))
		)
		const failures = outcomes.flatMap((o) => (o.status === "rejected" ? [o.reason] : []))
		if (failures.length > 0) throw failures.find((f) => f instanceof PurgeRejected) ?? failures[0]
	}

	private async request(zone: string, tags: string[]): Promise<void> {
		const res = await fetch(`${api}/zones/${zone}/purge_cache`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${this.target.token}`,
			},
			body: JSON.stringify({ tags }),
			signal: AbortSignal.timeout(timeoutMs),
		})
		await res.body?.cancel()
		if (!res.ok) {
			throw new PurgeRejected(res.status, (Number(res.headers.get("retry-after")) || 0) * 1000)
		}
	}
}

export function startLookupPurge(queue: LookupPurge): void {
	let running = false
	setInterval(async () => {
		if (running) return
		running = true
		try {
			await queue.flush()
		} catch (err) {
			log.error("lookup miss flush failed", { error: (err as Error).message })
		} finally {
			running = false
		}
	}, tickMs).unref()
}
