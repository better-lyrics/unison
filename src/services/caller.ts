import { setBanned } from "@/db/bans"
import { autoActionable } from "@/db/predicates"
import { getOrCreateUser } from "@/db/users"
import { Logger } from "@/infra/logger"
import type { Env, User } from "@/types"
import { clientOrigin } from "@/utils/read-rate-limit"

const log = new Logger("caller")

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

async function isActionable(env: Env, userId: number): Promise<boolean> {
	const row = await env.DB.prepare(
		`SELECT ${autoActionable("u")} AS actionable FROM users u WHERE u.id = ?`
	)
		.bind(userId)
		.first<{ actionable: boolean }>()
	return row?.actionable === true
}

export async function resolveCaller(
	env: Env,
	keyId: string,
	request: Request,
	headers: Record<string, string | undefined>
): Promise<User> {
	const origin = clientOrigin(headers, env.EDGE_SHARED_SECRET)
	const user = await getOrCreateUser(env, keyId, origin)
	if (origin.flagged && user.banned_at === null && !READ_METHODS.has(request.method)) {
		try {
			if (await isActionable(env, user.id)) await setBanned(env, keyId, true, { source: "edge" })
		} catch (err) {
			log.error("auto action failed", { keyId, error: String(err) })
		}
	}
	return user
}
