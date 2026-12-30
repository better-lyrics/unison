import { config } from "@/config"
import { AVATAR_COLUMNS, AVATAR_JOINS, type AvatarRow, avatarUrlForRow } from "@/db/avatar-join"
import { getBadgeSummaries } from "@/db/badge-summary"
import { getXpForUsers } from "@/db/contribution-events"
import { getCuratorTierMap } from "@/db/leaderboard"
import { readByIds } from "@/infra/database"
import type { Env, Mark, MarkActor, RevisionEditor } from "@/types"
import { generatePetName } from "@/utils/petname"
import { levelForXp, levelProgress } from "@/utils/xp"

const peopleSql = (ids: string) => `SELECT u.id, u.key_id, u.nickname, ${AVATAR_COLUMNS}
	FROM users u
	${AVATAR_JOINS}
	WHERE u.id IN (${ids})`

export async function resolveActors(
	env: Env,
	userIds: (number | null | undefined)[]
): Promise<Map<number, MarkActor>> {
	const ids = [...new Set(userIds.filter((id): id is number => id != null))]
	if (ids.length === 0) return new Map()

	const [{ results }, tierMap, xpMap, summaries] = await Promise.all([
		env.DB.prepare(readByIds(ids, peopleSql))
			.bind(...ids)
			.all<AvatarRow & { id: number | string; key_id: string; nickname: string | null }>(),
		getCuratorTierMap(env),
		getXpForUsers(env, ids),
		getBadgeSummaries(env, ids),
	])

	const actors = new Map<number, MarkActor>()
	for (const user of results) {
		const id = Number(user.id)
		const summary = summaries.get(id)
		const xp = xpMap.get(id) ?? 0
		const info = levelForXp(xp, config.gamification.xp.levelThresholds)
		actors.set(id, {
			keyId: user.key_id,
			displayName: user.nickname ?? generatePetName(user.key_id),
			tier: tierMap.get(user.key_id) ?? null,
			level: info.level,
			levelProgress: levelProgress(xp, info.xpForNext, info.xpFloor),
			badgeCount: summary?.badgeCount ?? 0,
			topBadge: summary?.topBadge ?? null,
			featured: summary?.featured ?? [],
			avatarUrl: avatarUrlForRow(user),
		})
	}
	return actors
}

export const peopleIds = (rows: { submitter_id?: number | null; editor_ids?: number[] | null }[]) =>
	rows.flatMap((r) => [r.submitter_id, ...(r.editor_ids ?? [])])

export function editorsOf(
	row: { editor_ids?: number[] | null },
	actors: Map<number, MarkActor>
): RevisionEditor[] {
	return (row.editor_ids ?? []).flatMap((id) => {
		const actor = actors.get(id)
		return actor
			? [{ keyId: actor.keyId, displayName: actor.displayName, avatarUrl: actor.avatarUrl }]
			: []
	})
}

export async function buildSealMarks(
	env: Env,
	rows: {
		id: number
		committee_approved_at?: number | null
		committee_approved_by?: number | null
	}[]
): Promise<Map<number, Mark[]>> {
	const approved = rows.filter(
		(r) => r.committee_approved_at != null && r.committee_approved_by != null
	)
	if (approved.length === 0) return new Map()

	const actors = await resolveActors(
		env,
		approved.map((r) => r.committee_approved_by)
	)

	const marks = new Map<number, Mark[]>()
	for (const r of approved) {
		marks.set(Number(r.id), [
			{
				type: "seal",
				label: config.gamification.seal.label,
				icon: "/badges/committee/image.svg",
				by: actors.get(Number(r.committee_approved_by)),
				at: Number(r.committee_approved_at),
			},
		])
	}
	return marks
}
