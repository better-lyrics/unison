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
}
