import Redis from "ioredis"
import { Logger } from "./logger"

const log = new Logger("cache")

let redis: Redis | null = null

export function getRedis(redisUrl: string): Redis {
	if (!redis) {
		redis = new Redis(redisUrl)
		redis.on("error", (err) => {
			console.error("redis connection error", err.message)
		})
	}
	return redis
}

export async function closeRedis(): Promise<void> {
	if (redis) {
		redis.disconnect()
		redis = null
	}
}

// Writes a JSON value unless the stored one has a higher `version`, so a late writer cannot roll it
// back. An equal version replaces it: it was built from the same version or a later read, and a stale
// copy at the current version (say, from before a config change) must be replaceable.
const PUT_IF_NEWER = `
local current = redis.call("GET", KEYS[1])
if current then
	local ok, decoded = pcall(cjson.decode, current)
	if ok and type(decoded) == "table" and tonumber(decoded.version) and tonumber(decoded.version) > tonumber(ARGV[2]) then
		return 0
	end
end
redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[3])
return 1
`

// Increments a version counter and raises it to at least ARGV[1], so a counter Redis lost restarts
// above every version it handed out before (callers pass the epoch in milliseconds).
const BUMP_VERSION = `
local next = redis.call("INCR", KEYS[1])
local floor = tonumber(ARGV[1])
if floor and next < floor then
	redis.call("SET", KEYS[1], ARGV[1])
	return floor
end
return next
`

// Moves up to ARGV[1] random members from one set to another and returns them, so a member a worker
// claimed stays visible until it finishes, and one re-added to the source meanwhile is claimed again.
const CLAIM_MEMBERS = `
local members = redis.call("SPOP", KEYS[1], ARGV[1])
if #members > 0 then redis.call("SADD", KEYS[2], unpack(members)) end
return members
`

// Moves every member of one set into another and returns how many there were.
const MOVE_ALL_MEMBERS = `
local n = redis.call("SCARD", KEYS[1])
if n > 0 then
	redis.call("SUNIONSTORE", KEYS[2], KEYS[2], KEYS[1])
	redis.call("DEL", KEYS[1])
end
return n
`

export class KVCompat {
	private redis: Redis

	constructor(redis: Redis) {
		this.redis = redis
	}

	async get(key: string): Promise<string | null> {
		try {
			return await this.redis.get(key)
		} catch (err) {
			log.warn("cache get failed", { error: (err as Error).message })
			return null
		}
	}

	async put(
		key: string,
		value: string,
		opts?: { expirationTtl?: number; required?: boolean }
	): Promise<void> {
		try {
			if (opts?.expirationTtl) {
				await this.redis.setex(key, opts.expirationTtl, value)
			} else {
				await this.redis.set(key, value)
			}
		} catch (err) {
			if (opts?.required) throw new Error("Required cache write failed")
			log.warn("cache put failed", { error: (err as Error).message })
		}
	}

	async delete(key: string): Promise<void> {
		try {
			await this.redis.del(key)
		} catch (err) {
			log.warn("cache delete failed", { error: (err as Error).message })
		}
	}

	async getDel(key: string): Promise<string | null> {
		try {
			return await this.redis.getdel(key)
		} catch (err) {
			log.warn("cache getDel failed", { error: (err as Error).message })
			return null
		}
	}

	async keys(pattern: string): Promise<string[]> {
		try {
			const found: string[] = []
			let cursor = "0"
			do {
				const [next, batch] = await this.redis.scan(cursor, "MATCH", pattern, "COUNT", 100)
				found.push(...batch)
				cursor = next
			} while (cursor !== "0")
			return found
		} catch (err) {
			log.warn("cache keys failed", { pattern, error: (err as Error).message })
			return []
		}
	}

	async incr(key: string, ttlSeconds: number): Promise<void> {
		try {
			await this.redis.multi().incr(key).expire(key, ttlSeconds).exec()
		} catch (err) {
			log.warn("cache incr failed", { key, error: (err as Error).message })
		}
	}

	// Fail-open: brief Redis outages disable nonce replay protection,
	// but the ±5min timestamp window in isTimestampFresh is the secondary defense.
	async setNX(key: string, value: string, ttlSeconds: number): Promise<boolean> {
		try {
			const result = await this.redis.set(key, value, "EX", ttlSeconds, "NX")
			return result === "OK"
		} catch (err) {
			log.warn("cache setNX failed, allowing request", {
				key,
				error: (err as Error).message,
			})
			return true
		}
	}

	async bumpVersion(key: string, atLeast: number): Promise<number | null> {
		try {
			return Number(await this.redis.eval(BUMP_VERSION, 1, key, String(Math.floor(atLeast))))
		} catch (err) {
			log.warn("cache bumpVersion failed", { key, error: (err as Error).message })
			return null
		}
	}

	/** Adds members to a set; false when the write failed. */
	async sAdd(key: string, members: readonly string[]): Promise<boolean> {
		if (members.length === 0) return true
		try {
			await this.redis.sadd(key, ...members)
			return true
		} catch (err) {
			log.warn("cache sAdd failed", { key, error: (err as Error).message })
			return false
		}
	}

	async sCard(key: string): Promise<number | null> {
		try {
			return await this.redis.scard(key)
		} catch (err) {
			log.warn("cache sCard failed", { key, error: (err as Error).message })
			return null
		}
	}

	/** Moves up to `count` members of `from` into `to` and returns them; [] when Redis failed. */
	async sClaim(from: string, to: string, count: number): Promise<string[]> {
		try {
			const members = await this.redis.eval(CLAIM_MEMBERS, 2, from, to, String(count))
			return Array.isArray(members) ? members.map(String) : []
		} catch (err) {
			log.warn("cache sClaim failed", { from, error: (err as Error).message })
			return []
		}
	}

	/** Moves every member of `from` into `to`; null when Redis failed. */
	async sMoveAll(from: string, to: string): Promise<number | null> {
		try {
			return Number(await this.redis.eval(MOVE_ALL_MEMBERS, 2, from, to))
		} catch (err) {
			log.warn("cache sMoveAll failed", { from, error: (err as Error).message })
			return null
		}
	}

	/** Removes members from a set; false when the write failed. */
	async sRem(key: string, members: readonly string[]): Promise<boolean> {
		if (members.length === 0) return true
		try {
			await this.redis.srem(key, ...members)
			return true
		} catch (err) {
			log.warn("cache sRem failed", { key, error: (err as Error).message })
			return false
		}
	}

	async putIfNewer<T extends { version: number }>(
		key: string,
		value: T,
		ttlSeconds: number
	): Promise<boolean> {
		try {
			const written = await this.redis.eval(
				PUT_IF_NEWER,
				1,
				key,
				JSON.stringify(value),
				String(value.version),
				String(ttlSeconds)
			)
			return written === 1
		} catch (err) {
			log.warn("cache putIfNewer failed", { key, error: (err as Error).message })
			return false
		}
	}
}
