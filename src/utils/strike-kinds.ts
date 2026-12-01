export type CohortStrikeKind = "cohort" | "clique" | "upload_cohort"

export const CASE_EVENT_OF = {
	cohort: "vote_cohort",
	clique: "vote_clique",
	upload_cohort: "upload_cohort",
} as const satisfies Record<CohortStrikeKind, string>

export type CaseEventKind = (typeof CASE_EVENT_OF)[CohortStrikeKind]

export const COHORT_STRIKE_KINDS = Object.keys(CASE_EVENT_OF) as CohortStrikeKind[]
export const CASE_EVENT_KINDS: CaseEventKind[] = Object.values(CASE_EVENT_OF)

export const sqlList = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(", ")

export const COHORT_STRIKE_KINDS_SQL = sqlList(COHORT_STRIKE_KINDS)
