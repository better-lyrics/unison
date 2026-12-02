import { config } from "@/config"
import { type SoleConfirmer, findSoleConfirmers } from "@/db/board-credit"
import type { Env } from "@/types"
import { notify } from "@/utils/ntfy"

const NOTICE_KEY = "board:sole-confirmers"
const LISTED_KEYS = 10

export async function checkSoleConfirmers(
	env: Env
): Promise<{ keys: SoleConfirmer[]; notified: boolean }> {
	const keys = await findSoleConfirmers(env)
	if (keys.length === 0) return { keys, notified: false }

	const ids = keys.map((k) => k.keyId)
	const raw = await env.CACHE.get(NOTICE_KEY)
	const told = new Set<string>(raw === null ? [] : JSON.parse(raw))
	if (ids.every((id) => told.has(id))) return { keys, notified: false }

	const { soleProofAlert, soleProofWindowSec } = config.board
	const listed = keys
		.slice(0, LISTED_KEYS)
		.map((k) => `${k.keyId.slice(0, 12)} (${k.curators})`)
		.join(", ")
	const more = keys.length > LISTED_KEYS ? `, and ${keys.length - LISTED_KEYS} more` : ""
	const notified = await notify(
		`Standing keys that alone confirm ${soleProofAlert}+ curators over ${soleProofWindowSec / 86400} days (${keys.length}): ${listed}${more}.`,
		{ title: "Unison board credit" }
	)
	if (notified) {
		await env.CACHE.put(NOTICE_KEY, JSON.stringify(ids), { expirationTtl: soleProofWindowSec })
	}
	return { keys, notified }
}
