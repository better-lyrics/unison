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
			log.warn("cache get failed", { key, error: (err as Error).message })
			return null
		}
	}

	async put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> {
		try {
			if (opts?.expirationTtl) {
				await this.redis.setex(key, opts.expirationTtl, value)
			} else {
				await this.redis.set(key, value)
			}
		} catch (err) {
			log.warn("cache put failed", { key, error: (err as Error).message })
		}
	}

	async delete(...keys: string[]): Promise<void> {
		try {
			await this.redis.del(...keys)
		} catch (err) {
			log.warn("cache delete failed", {
				key: keys[0],
				count: keys.length,
				error: (err as Error).message,
			})
		}
	}

	async getDel(key: string): Promise<string | null> {
		try {
			return await this.redis.getdel(key)
		} catch (err) {
			log.warn("cache getDel failed", { key, error: (err as Error).message })
			return null
		}
	}

	// Fail-open: brief Redis outages disable nonce replay protection,
	// but the ±5min timestamp window in isTimestampFresh is the secondary defense.
	async setNX(key: string, value: string, ttlSeconds: number): Promise<boolean> {
		return (await this.trySetNX(key, value, ttlSeconds)) ?? true
	}

	/** True for the first caller, false for later ones, null when Redis cannot confirm either. */
	async claim(key: string, ttlSeconds?: number): Promise<boolean | null> {
		return this.trySetNX(key, "1", ttlSeconds)
	}

	private async trySetNX(key: string, value: string, ttlSeconds?: number): Promise<boolean | null> {
		try {
			const result = ttlSeconds
				? await this.redis.set(key, value, "EX", ttlSeconds, "NX")
				: await this.redis.set(key, value, "NX")
			return result === "OK"
		} catch (err) {
			log.warn("cache set if absent failed", { key, error: (err as Error).message })
			return null
		}
	}
}
