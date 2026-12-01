import { config } from "@/config"
import { NOW_EPOCH } from "@/db/predicates"
import type { Env } from "@/types"
import { hmacSha256Hex } from "@/utils/hash"
import type { ClientOrigin } from "@/utils/read-rate-limit"

export async function recordKeyOrigin(
	env: Env,
	keyId: string,
	origin: ClientOrigin
): Promise<void> {
	const salt = env.KEY_ORIGIN_SALT
	const ipHash = salt && origin.ip !== "unknown" ? hmacSha256Hex(salt, origin.ip) : null
	await env.DB.prepare(
		`INSERT INTO key_origins (key_id, ip_hash, asn, edge) VALUES (?, ?, ?, ?)
		ON CONFLICT (key_id) DO NOTHING`
	)
		.bind(keyId, ipHash, origin.asn, origin.edge)
		.run()
}

export async function pruneKeyOrigins(env: Env): Promise<number> {
	const pruned = await env.DB.prepare(
		`DELETE FROM key_origins WHERE seen_at < ${NOW_EPOCH} - ? RETURNING 1`
	)
		.bind(config.keyOrigins.retentionSec)
		.all()
	return pruned.results.length
}

export interface CohortOrigins {
	topAsn: { asn: number; keys: number } | null
	noEdgeKeys: number
}

export async function cohortOrigins(env: Env, keyIds: string[]): Promise<CohortOrigins> {
	const row = await env.DB.prepare(
		`WITH o AS (SELECT asn, edge FROM key_origins WHERE key_id = ANY(?::text[]))
		SELECT
			(SELECT json_build_object('asn', asn, 'keys', COUNT(*)) FROM o
				WHERE asn IS NOT NULL GROUP BY asn ORDER BY COUNT(*) DESC, asn LIMIT 1) AS top_asn,
			(SELECT COUNT(*) FROM o WHERE edge = FALSE) AS no_edge`
	)
		.bind(keyIds)
		.first<{ top_asn: { asn: number; keys: number } | null; no_edge: number | string }>()
	return {
		topAsn: row?.top_asn ? { asn: Number(row.top_asn.asn), keys: Number(row.top_asn.keys) } : null,
		noEdgeKeys: Number(row?.no_edge ?? 0),
	}
}
