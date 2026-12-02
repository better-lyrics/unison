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

// Writes a JSON value only when its `version` is above the stored one, so a late writer cannot roll it back.
const PUT_IF_NEWER = `
local current = redis.call("GET", KEYS[1])
if current then
	local ok, decoded = pcall(cjson.decode, current)
	if ok and type(decoded) == "table" and tonumber(decoded.version) and tonumber(decoded.version) >= tonumber(ARGV[2]) then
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

	async sPop(key: string, count: number): Promise<string[]> {
		try {
			return await this.redis.spop(key, count)
		} catch (err) {
			log.warn("cache sPop failed", { key, error: (err as Error).message })
			return []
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
