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

export type CaseFamily = "vote" | "upload"

const CASE_FAMILY: Record<CohortStrikeKind, CaseFamily> = {
	cohort: "vote",
	clique: "vote",
	upload_cohort: "upload",
}

const familyKindsSql = (family: CaseFamily) =>
	sqlList(COHORT_STRIKE_KINDS.filter((kind) => CASE_FAMILY[kind] === family))

export const holdInFamilySql = (hold: string, family: CaseFamily): string =>
	`${hold}.strike_id IN (SELECT id FROM vote_strikes WHERE kind IN (${familyKindsSql(family)}))`

const familyOfStrikeSql = (strikeId: string) =>
	`(SELECT kind IN (${familyKindsSql("upload")}) FROM vote_strikes WHERE id = ${strikeId})`

export const sameFamilySql = (strikeA: string, strikeB: string): string =>
	`${familyOfStrikeSql(strikeA)} = ${familyOfStrikeSql(strikeB)}`
