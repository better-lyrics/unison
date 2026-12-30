import { config } from "@/config"
import { evaluateAndAward } from "@/db/badges"
import type { Env } from "@/types"

export async function backfillBadges(env: Env): Promise<{ evaluated: number; awarded: number }> {
	const blacklisted = [...config.linking.blacklistedKeyIds]

	const parts = [
		"SELECT DISTINCT user_id FROM contribution_events",
		"SELECT user_id FROM committee_members",
		"SELECT DISTINCT submitter_id AS user_id FROM lyrics WHERE submitter_id IS NOT NULL",
		"SELECT DISTINCT user_id FROM reports",
	]
	if (blacklisted.length > 0) {
		parts.push(
			`SELECT id AS user_id FROM users WHERE key_id IN (${blacklisted.map(() => "?").join(", ")})`
		)
	}
	const sql = parts.join(" UNION ")

	const earners = await env.DB.prepare(sql)
		.bind(...blacklisted)
		.all<{ user_id: number }>()

	const userIds = earners.results.map((r) => r.user_id)
	const awarded = await evaluateAndAward(env, userIds)
	return { evaluated: userIds.length, awarded: awarded.length }
}
