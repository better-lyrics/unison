import { SUPPORTER_ACTIVE_PREDICATE, SUPPORTER_LEVEL_PREDICATE } from "@/db/predicates"
import type { Env } from "@/types"

export const SUPPORTER_KEY = "supporter"

export interface MembershipState {
	membershipId: string
	email: string | null
	name: string | null
	levelName: string | null
	status: string
	startedAt: number | null
	currentPeriodEnd: number | null
	eventAt: number
}

export interface SupporterStanding {
	active: boolean
	since: number | null
	until: number | null
}

export interface SupporterStandingRow {
	supporter_active: boolean | null
	supporter_since: number | string | null
	supporter_until: number | string | null
}

export const SUPPORTER_STANDING_COLUMNS =
	"st.supporter_active, st.supporter_since, st.supporter_until"

export const SUPPORTER_STANDING_JOIN = `LEFT JOIN LATERAL (
	SELECT bool_or(COALESCE(${SUPPORTER_ACTIVE_PREDICATE}, FALSE)) AS supporter_active,
		MIN(s.started_at) AS supporter_since,
		MAX(s.current_period_end) AS supporter_until
	FROM supporters s
	WHERE s.user_id = u.id AND ${SUPPORTER_LEVEL_PREDICATE}
) st ON TRUE`

export function standingFromRow(row: SupporterStandingRow): SupporterStanding | null {
	if (row.supporter_active == null) return null
	return {
		active: row.supporter_active,
		since: row.supporter_since == null ? null : Number(row.supporter_since),
		until: row.supporter_until == null ? null : Number(row.supporter_until),
	}
}

export async function getSupporterStanding(
	env: Env,
	userId: number
): Promise<SupporterStanding | null> {
	const row = await env.DB.prepare(
		`SELECT ${SUPPORTER_STANDING_COLUMNS} FROM users u ${SUPPORTER_STANDING_JOIN} WHERE u.id = ?`
	)
		.bind(userId)
		.first<SupporterStandingRow>()
	return row ? standingFromRow(row) : null
}
