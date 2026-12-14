import { config } from "@/config"
import {
	type WithdrawnSuggestion,
	restoreWithdrawnSuggestion,
	withdrawOwnSuggestions,
} from "@/db/lyric-revisions"
import { updateReputations } from "@/db/reputation"
import type { D1Compat } from "@/infra/database"
import { MARK_SCORE_STALE } from "@/jobs/score-updater"
import type { Env } from "@/types"
import type { MigrationCounts } from "@/utils/migration-session"
import { generatePetName } from "@/utils/petname"

const now = () => Math.floor(Date.now() / 1000)

export interface MigrationResolved {
	oldUserId: number
	newUserId: number | null
	oldNickname: string | null
	newNickname: string | null
	oldDisplayName: string
	newDisplayName: string
	counts: MigrationCounts
}

export interface MigrationSnapshot {
	users: unknown[]
	votes: unknown[]
	reports: unknown[]
	lyrics: unknown[]
	request_fulfillments: unknown[]
	discord_links: unknown[]
	lyrics_requests: unknown[]
	lyric_revisions?: unknown[]
	withdrawn_suggestions?: (number | WithdrawnSuggestion)[]
	contribution_events?: unknown[]
	notifications?: unknown[]
	badge_awards?: unknown[]
	committee_members?: unknown[]
	supporters?: unknown[]
	boosts?: unknown[]
	rejections?: unknown[]
	council_events?: unknown[]
	council_bookmarks?: unknown[]
	applicant_opinions?: unknown[]
	metadata_proposals?: unknown[]
	metadata_votes?: unknown[]
	report_case_votes?: unknown[]
	exam_decisions?: unknown[]
	committee_approvals?: unknown[]
	vote_strikes?: unknown[]
	vote_budget_ledger?: unknown[]
	vote_strike_holds?: unknown[]
	provider_votes?: unknown[]
	provider_reports?: unknown[]
}

export interface MigrationResult {
	moved: {
		submissions: number
		votes: number
		reports: number
		fulfillments: number
		collisionsDropped: number
	}
	snapshot: MigrationSnapshot
	affectedLyricsIds: number[]
	affectedVideoIds: string[]
	/** Provider entries whose votes moved; marked stale, so callers rescore them. */
	affectedProviderEntryIds: number[]
}

export type MigrationRunError =
	| { error: "OLD_KEY_NO_USER" }
	| { error: "SAME_KEY" }
	| { error: "BOTH_KEYS_LINKED" }

async function count(env: Env, sql: string, params: unknown[]): Promise<number> {
	const row = await env.DB.prepare(sql)
		.bind(...params)
		.first<{ n: number }>()
	return row?.n ?? 0
}

// Reads only: resolve the two identities and count the old identity's holdings (what the survivor keeps).
export async function computeMigrationPlan(
	env: Env,
	oldKey: string,
	newKey: string
): Promise<MigrationResolved | { error: "OLD_KEY_NO_USER" }> {
	const oldUser = await env.DB.prepare("SELECT id, nickname FROM users WHERE key_id = ?")
		.bind(oldKey)
		.first<{ id: number; nickname: string | null }>()
	if (!oldUser) return { error: "OLD_KEY_NO_USER" }
	const oldUserId = oldUser.id

	const newUser = await env.DB.prepare("SELECT id, nickname FROM users WHERE key_id = ?")
		.bind(newKey)
		.first<{ id: number; nickname: string | null }>()
	const newUserId = newUser?.id ?? null

	const submissions = await count(
		env,
		"SELECT COUNT(*)::int AS n FROM lyrics WHERE submitter_id = ?",
		[oldUserId]
	)
	const votes = await count(env, "SELECT COUNT(*)::int AS n FROM votes WHERE user_id = ?", [
		oldUserId,
	])
	const reports = await count(env, "SELECT COUNT(*)::int AS n FROM reports WHERE user_id = ?", [
		oldUserId,
	])
	const fulfillments = await count(
		env,
		"SELECT COUNT(*)::int AS n FROM request_fulfillments WHERE submitter_id = ?",
		[oldUserId]
	)

	let voteCollisions = 0
	let reportCollisions = 0
	if (newUserId !== null) {
		voteCollisions = await count(
			env,
			"SELECT COUNT(*)::int AS n FROM votes WHERE user_id = ? AND lyrics_id IN (SELECT lyrics_id FROM votes WHERE user_id = ?)",
			[newUserId, oldUserId]
		)
		reportCollisions = await count(
			env,
			"SELECT COUNT(*)::int AS n FROM reports WHERE user_id = ? AND lyrics_id IN (SELECT lyrics_id FROM reports WHERE user_id = ?)",
			[newUserId, oldUserId]
		)
	}

	const reqCollisions = await count(
		env,
		`SELECT COUNT(*)::int AS n FROM lyrics_requests
		 WHERE requester_id = ? AND requester_type = 'extension'
		   AND video_id IN (SELECT video_id FROM lyrics_requests WHERE requester_id = ? AND requester_type = 'extension')`,
		[newKey, oldKey]
	)

	return {
		oldUserId,
		newUserId,
		oldNickname: oldUser.nickname ?? null,
		newNickname: newUser?.nickname ?? null,
		oldDisplayName: oldUser.nickname ?? generatePetName(oldKey),
		newDisplayName: newUser?.nickname ?? generatePetName(newKey),
		counts: {
			submissions,
			votes,
			reports,
			fulfillments,
			collisions: voteCollisions + reportCollisions + reqCollisions,
		},
	}
}

function entryIdsOf(rows: unknown[] | undefined): number[] {
	return [...new Set((rows ?? []).map((r) => Number((r as { entry_id: number }).entry_id)))]
}

async function markProviderEntriesStale(tx: D1Compat, entryIds: readonly number[]): Promise<void> {
	if (entryIds.length === 0) return
	await tx
		.prepare(`UPDATE provider_entries SET ${MARK_SCORE_STALE} WHERE id = ANY(?::int[])`)
		.bind([...entryIds])
		.run()
}

async function all<T>(tx: D1Compat, sql: string, params: unknown[]): Promise<T[]> {
	const { results } = await tx
		.prepare(sql)
		.bind(...params)
		.all<T>()
	return results
}

async function countTx(tx: D1Compat, sql: string, params: unknown[]): Promise<number> {
	const row = await tx
		.prepare(sql)
		.bind(...params)
		.first<{ n: number }>()
	return row?.n ?? 0
}

export async function runMigration(
	env: Env,
	params: { oldKey: string; newKey: string; keepNickname?: "old" | "new"; migrationId: number }
): Promise<MigrationResult | MigrationRunError> {
	const { oldKey, newKey, keepNickname, migrationId } = params
	if (oldKey === newKey) return { error: "SAME_KEY" }

	return env.DB.transaction(async (tx) => {
		const oldUser = await tx
			.prepare("SELECT id FROM users WHERE key_id = ?")
			.bind(oldKey)
			.first<{ id: number }>()
		if (!oldUser) return { error: "OLD_KEY_NO_USER" } as const
		const oldId = oldUser.id

		const newUser = await tx
			.prepare("SELECT id FROM users WHERE key_id = ?")
			.bind(newKey)
			.first<{ id: number }>()
		const newId = newUser?.id ?? null

		const oldLink = await tx
			.prepare("SELECT discord_id FROM discord_links WHERE key_id = ?")
			.bind(oldKey)
			.first<{ discord_id: string }>()
		const newLink = await tx
			.prepare("SELECT discord_id FROM discord_links WHERE key_id = ?")
			.bind(newKey)
			.first<{ discord_id: string }>()
		if (oldLink && newLink) return { error: "BOTH_KEYS_LINKED" } as const

		const ids = newId !== null ? [oldId, newId] : [oldId]
		const keys = [oldKey, newKey]

		const snapshot: MigrationSnapshot = {
			users: await all(tx, "SELECT * FROM users WHERE key_id = ANY(?)", [keys]),
			votes: await all(tx, "SELECT * FROM votes WHERE user_id = ANY(?)", [ids]),
			reports: await all(tx, "SELECT * FROM reports WHERE user_id = ANY(?)", [ids]),
			lyrics: await all(
				tx,
				"SELECT * FROM lyrics WHERE submitter_id = ANY(?) OR deleted_by_user_id = ANY(?)",
				[ids, ids]
			),
			request_fulfillments: await all(
				tx,
				"SELECT * FROM request_fulfillments WHERE submitter_id = ANY(?)",
				[ids]
			),
			discord_links: await all(tx, "SELECT * FROM discord_links WHERE key_id = ANY(?)", [keys]),
			lyrics_requests: await all(tx, "SELECT * FROM lyrics_requests WHERE requester_id = ANY(?)", [
				keys,
			]),
			lyric_revisions: await all(
				tx,
				"SELECT id, author_id, reviewed_by FROM lyric_revisions WHERE author_id = ANY(?) OR reviewed_by = ANY(?)",
				[ids, ids]
			),
		}

		const votesRows = snapshot.votes as { user_id: number; lyrics_id: number }[]
		const lyricsRows = snapshot.lyrics as {
			id: number
			submitter_id: number | null
			video_id: string
		}[]
		const reportsRows = snapshot.reports as { user_id: number }[]
		const fulfillmentRows = snapshot.request_fulfillments as { submitter_id: number | null }[]

		const moved = {
			submissions: lyricsRows.filter((r) => r.submitter_id === oldId).length,
			votes: votesRows.filter((r) => r.user_id === oldId).length,
			reports: reportsRows.filter((r) => r.user_id === oldId).length,
			fulfillments: fulfillmentRows.filter((r) => r.submitter_id === oldId).length,
			collisionsDropped: 0,
		}

		const affectedLyricsIds = [
			...new Set<number>([...votesRows.map((r) => r.lyrics_id), ...lyricsRows.map((r) => r.id)]),
		]
		const affectedVideoIds = [...new Set<string>(lyricsRows.map((r) => r.video_id))]
		// Moved provider votes now weigh as the account's, and a clash drops one; the safety net in
		// the score cron picks the marks up if the caller's own rescore does not run.
		let affectedProviderEntryIds: number[] = []

		let voteCollisions = 0
		let reportCollisions = 0
		if (newId !== null) {
			voteCollisions = await countTx(
				tx,
				"SELECT COUNT(*)::int AS n FROM votes WHERE user_id = ? AND lyrics_id IN (SELECT lyrics_id FROM votes WHERE user_id = ?)",
				[newId, oldId]
			)
			await tx
				.prepare(
					"DELETE FROM votes WHERE user_id = ? AND lyrics_id IN (SELECT lyrics_id FROM votes WHERE user_id = ?)"
				)
				.bind(newId, oldId)
				.run()
			await tx.prepare("UPDATE votes SET user_id = ? WHERE user_id = ?").bind(oldId, newId).run()

			snapshot.vote_budget_ledger = await all(
				tx,
				"SELECT * FROM vote_budget_ledger WHERE user_id = ANY(?)",
				[ids]
			)
			await tx
				.prepare(
					`INSERT INTO vote_budget_ledger
						(user_id, entry_kind, lyrics_id, provider_entry_id, direction, first_at, counts_at)
					SELECT ?, entry_kind, lyrics_id, provider_entry_id, direction, first_at, counts_at
					FROM vote_budget_ledger WHERE user_id = ?
					ON CONFLICT DO NOTHING`
				)
				.bind(oldId, newId)
				.run()
			await tx.prepare("DELETE FROM vote_budget_ledger WHERE user_id = ?").bind(newId).run()

			// The new key's provider votes and reports join the account; on a clash the account's own stay.
			snapshot.provider_votes = await all(
				tx,
				"SELECT * FROM provider_votes WHERE user_id = ANY(?)",
				[ids]
			)
			snapshot.provider_reports = await all(
				tx,
				"SELECT * FROM provider_reports WHERE user_id = ANY(?)",
				[ids]
			)
			for (const table of ["provider_votes", "provider_reports"]) {
				await tx
					.prepare(
						`DELETE FROM ${table} WHERE user_id = ? AND entry_id IN (SELECT entry_id FROM ${table} WHERE user_id = ?)`
					)
					.bind(newId, oldId)
					.run()
				await tx
					.prepare(`UPDATE ${table} SET user_id = ? WHERE user_id = ?`)
					.bind(oldId, newId)
					.run()
			}
			affectedProviderEntryIds = entryIdsOf(snapshot.provider_votes)
			await markProviderEntriesStale(tx, affectedProviderEntryIds)

			reportCollisions = await countTx(
				tx,
				"SELECT COUNT(*)::int AS n FROM reports WHERE user_id = ? AND lyrics_id IN (SELECT lyrics_id FROM reports WHERE user_id = ?)",
				[newId, oldId]
			)
			await tx
				.prepare(
					"DELETE FROM reports WHERE user_id = ? AND lyrics_id IN (SELECT lyrics_id FROM reports WHERE user_id = ?)"
				)
				.bind(newId, oldId)
				.run()
			await tx.prepare("UPDATE reports SET user_id = ? WHERE user_id = ?").bind(oldId, newId).run()

			await tx
				.prepare("UPDATE lyrics SET submitter_id = ? WHERE submitter_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE lyrics SET deleted_by_user_id = ? WHERE deleted_by_user_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE request_fulfillments SET submitter_id = ? WHERE submitter_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE lyric_revisions SET author_id = ? WHERE author_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE lyric_revisions SET reviewed_by = ? WHERE reviewed_by = ?")
				.bind(oldId, newId)
				.run()
			snapshot.withdrawn_suggestions = await withdrawOwnSuggestions(tx, oldId)
		}

		const reqCollisions = await countTx(
			tx,
			`SELECT COUNT(*)::int AS n FROM lyrics_requests
			 WHERE requester_id = ? AND requester_type = 'extension'
			   AND video_id IN (SELECT video_id FROM lyrics_requests WHERE requester_id = ? AND requester_type = 'extension')`,
			[newKey, oldKey]
		)
		await tx
			.prepare(
				`DELETE FROM lyrics_requests
				 WHERE requester_id = ? AND requester_type = 'extension'
				   AND video_id IN (SELECT video_id FROM lyrics_requests WHERE requester_id = ? AND requester_type = 'extension')`
			)
			.bind(newKey, oldKey)
			.run()
		await tx
			.prepare(
				"UPDATE lyrics_requests SET requester_id = ? WHERE requester_id = ? AND requester_type = 'extension'"
			)
			.bind(newKey, oldKey)
			.run()

		snapshot.contribution_events = await all(
			tx,
			"SELECT * FROM contribution_events WHERE user_id = ANY(?)",
			[ids]
		)
		snapshot.badge_awards = await all(tx, "SELECT * FROM badge_awards WHERE user_id = ANY(?)", [
			ids,
		])

		let contribCollisions = 0
		let badgeCollisions = 0
		if (newId !== null) {
			contribCollisions = await countTx(
				tx,
				`SELECT COUNT(*)::int AS n FROM contribution_events
				 WHERE user_id = ? AND (kind, ref_type, ref_id) IN
				   (SELECT kind, ref_type, ref_id FROM contribution_events WHERE user_id = ?)`,
				[newId, oldId]
			)
			await tx
				.prepare(
					`DELETE FROM contribution_events
					 WHERE user_id = ? AND (kind, ref_type, ref_id) IN
					   (SELECT kind, ref_type, ref_id FROM contribution_events WHERE user_id = ?)`
				)
				.bind(newId, oldId)
				.run()
			await tx
				.prepare("UPDATE contribution_events SET user_id = ? WHERE user_id = ?")
				.bind(oldId, newId)
				.run()

			badgeCollisions = await countTx(
				tx,
				`SELECT COUNT(*)::int AS n FROM badge_awards
				 WHERE user_id = ? AND badge_key IN (SELECT badge_key FROM badge_awards WHERE user_id = ?)`,
				[newId, oldId]
			)
			await tx
				.prepare(
					`UPDATE badge_awards AS survivor SET tier = dup.tier
					 FROM badge_awards AS dup
					 WHERE survivor.user_id = ? AND dup.user_id = ? AND dup.badge_key = survivor.badge_key
					   AND COALESCE(dup.tier, 0) > COALESCE(survivor.tier, 0)`
				)
				.bind(oldId, newId)
				.run()
			await tx
				.prepare(
					`DELETE FROM badge_awards
					 WHERE user_id = ? AND badge_key IN (SELECT badge_key FROM badge_awards WHERE user_id = ?)`
				)
				.bind(newId, oldId)
				.run()
			await tx
				.prepare("UPDATE badge_awards SET user_id = ? WHERE user_id = ?")
				.bind(oldId, newId)
				.run()

			snapshot.notifications = await all(
				tx,
				"SELECT * FROM notifications WHERE user_id = ANY(?) OR actor_id = ANY(?)",
				[ids, ids]
			)
			await tx
				.prepare(
					`DELETE FROM notifications
					 WHERE user_id = ? AND (kind, ref_id) IN
					   (SELECT kind, ref_id FROM notifications WHERE user_id = ?)`
				)
				.bind(newId, oldId)
				.run()
			await tx
				.prepare("UPDATE notifications SET user_id = ? WHERE user_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE notifications SET actor_id = ? WHERE actor_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("DELETE FROM notifications WHERE user_id = ? AND actor_id = ?")
				.bind(oldId, oldId)
				.run()
			await tx
				.prepare(
					`UPDATE users AS survivor SET
						notifications_seen_at = GREATEST(survivor.notifications_seen_at, merged.notifications_seen_at),
						notify_discord = survivor.notify_discord OR merged.notify_discord
					 FROM users AS merged
					 WHERE survivor.id = ? AND merged.id = ?`
				)
				.bind(oldId, newId)
				.run()

			snapshot.committee_members = await all(
				tx,
				"SELECT * FROM committee_members WHERE user_id = ANY(?)",
				[ids]
			)
			snapshot.supporters = await all(
				tx,
				"SELECT id, user_id FROM supporters WHERE user_id = ANY(?)",
				[ids]
			)
			snapshot.boosts = await all(
				tx,
				"SELECT id, booster_id FROM boosts WHERE booster_id = ANY(?)",
				[ids]
			)
			snapshot.rejections = await all(
				tx,
				"SELECT id, rejected_by FROM rejections WHERE rejected_by = ANY(?)",
				[ids]
			)
			snapshot.committee_approvals = await all(
				tx,
				"SELECT id, committee_approved_by FROM lyrics WHERE committee_approved_by = ANY(?)",
				[ids]
			)
			snapshot.council_events = await all(
				tx,
				"SELECT id, actor_id, subject_user_id FROM council_events WHERE actor_id = ANY(?) OR subject_user_id = ANY(?)",
				[ids, ids]
			)
			snapshot.council_bookmarks = await all(
				tx,
				"SELECT id, user_id FROM council_bookmarks WHERE user_id = ANY(?)",
				[ids]
			)
			snapshot.applicant_opinions = await all(
				tx,
				"SELECT * FROM applicant_opinions WHERE user_id = ANY(?)",
				[ids]
			)
			snapshot.metadata_proposals = await all(
				tx,
				"SELECT id, proposer_id FROM metadata_proposals WHERE proposer_id = ANY(?)",
				[ids]
			)
			snapshot.metadata_votes = await all(
				tx,
				"SELECT * FROM metadata_votes WHERE voter_id = ANY(?)",
				[ids]
			)
			snapshot.report_case_votes = await all(
				tx,
				"SELECT * FROM report_case_votes WHERE voter_id = ANY(?)",
				[ids]
			)
			snapshot.exam_decisions = await all(
				tx,
				"SELECT id, decided_by_user_id FROM exam_session WHERE decided_by_user_id = ANY(?)",
				[ids]
			)

			await tx
				.prepare(
					"UPDATE committee_members SET is_admin = TRUE WHERE user_id = ? AND EXISTS (SELECT 1 FROM committee_members WHERE user_id = ? AND is_admin)"
				)
				.bind(oldId, newId)
				.run()

			await tx
				.prepare(
					"DELETE FROM committee_members WHERE user_id = ? AND EXISTS (SELECT 1 FROM committee_members WHERE user_id = ?)"
				)
				.bind(newId, oldId)
				.run()
			await tx
				.prepare("UPDATE committee_members SET user_id = ? WHERE user_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE supporters SET user_id = ? WHERE user_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE boosts SET booster_id = ? WHERE booster_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE rejections SET rejected_by = ? WHERE rejected_by = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE lyrics SET committee_approved_by = ? WHERE committee_approved_by = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE council_events SET actor_id = ? WHERE actor_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE council_events SET subject_user_id = ? WHERE subject_user_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE council_bookmarks SET user_id = ? WHERE user_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare(
					"DELETE FROM applicant_opinions WHERE user_id = ? AND exam_session_id IN (SELECT exam_session_id FROM applicant_opinions WHERE user_id = ?)"
				)
				.bind(newId, oldId)
				.run()
			await tx
				.prepare("UPDATE applicant_opinions SET user_id = ? WHERE user_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE exam_session SET decided_by_user_id = ? WHERE decided_by_user_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE metadata_proposals SET proposer_id = ? WHERE proposer_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare(
					"DELETE FROM metadata_votes WHERE voter_id = ? AND proposal_id IN (SELECT proposal_id FROM metadata_votes WHERE voter_id = ?)"
				)
				.bind(newId, oldId)
				.run()
			await tx
				.prepare("UPDATE metadata_votes SET voter_id = ? WHERE voter_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare(
					"DELETE FROM report_case_votes WHERE voter_id = ? AND case_id IN (SELECT case_id FROM report_case_votes WHERE voter_id = ?)"
				)
				.bind(newId, oldId)
				.run()
			await tx
				.prepare("UPDATE report_case_votes SET voter_id = ? WHERE voter_id = ?")
				.bind(oldId, newId)
				.run()

			snapshot.vote_strikes = await all(
				tx,
				"SELECT id, submitter_id, undone_by FROM vote_strikes WHERE submitter_id = ANY(?) OR undone_by = ANY(?)",
				[ids, ids]
			)
			await tx
				.prepare("UPDATE vote_strikes SET submitter_id = ? WHERE submitter_id = ?")
				.bind(oldId, newId)
				.run()
			await tx
				.prepare("UPDATE vote_strikes SET undone_by = ? WHERE undone_by = ?")
				.bind(oldId, newId)
				.run()
			const strikeUsers = snapshot.users as SnapUser[]
			const survivorMark = strikeMarkOf(strikeUsers.find((u) => u.key_id === oldKey))
			const mergedMark = survivingStrikeMark(
				survivorMark,
				strikeMarkOf(strikeUsers.find((u) => u.key_id === newKey))
			)
			if (!sameStrikeMark(mergedMark, survivorMark)) {
				await tx
					.prepare("UPDATE users SET votes_discounted_at = ?, vote_strike_id = ? WHERE id = ?")
					.bind(mergedMark.votes_discounted_at, mergedMark.vote_strike_id, oldId)
					.run()
			}

			snapshot.vote_strike_holds = await all(
				tx,
				`SELECT strike_id, user_id, acted, released, acted_at, released_at
				FROM vote_strike_holds WHERE user_id = ANY(?)`,
				[ids]
			)
			await tx
				.prepare(
					`INSERT INTO vote_strike_holds (strike_id, user_id, acted, released, acted_at, released_at)
					SELECT strike_id, ?, acted, released, acted_at, released_at
					FROM vote_strike_holds WHERE user_id = ? AND NOT acted
					ON CONFLICT DO NOTHING`
				)
				.bind(oldId, newId)
				.run()
			await tx.prepare("DELETE FROM vote_strike_holds WHERE user_id = ?").bind(newId).run()
			await tx.prepare("DELETE FROM users WHERE id = ?").bind(newId).run()
		}
		await tx.prepare("UPDATE users SET key_id = ? WHERE id = ?").bind(newKey, oldId).run()

		// keepNickname only breaks the tie when both identities carry a nickname; a lone one always survives.
		const snapUsers = snapshot.users as { key_id: string; nickname: string | null }[]
		const oldNickname = snapUsers.find((u) => u.key_id === oldKey)?.nickname ?? null
		const newNickname = snapUsers.find((u) => u.key_id === newKey)?.nickname ?? null
		const survivingNickname =
			oldNickname && newNickname
				? keepNickname === "new"
					? newNickname
					: oldNickname
				: (oldNickname ?? newNickname)
		if (survivingNickname !== null && survivingNickname !== oldNickname) {
			await tx
				.prepare("UPDATE users SET nickname = ?, nickname_updated_at = ? WHERE id = ?")
				.bind(survivingNickname, now(), oldId)
				.run()
		}

		const snapAvatars = snapshot.users as SnapUser[]
		const oldAvatar = snapAvatars.find((u) => u.key_id === oldKey)
		const newAvatar = snapAvatars.find((u) => u.key_id === newKey)
		if (!oldAvatar?.avatar_type && newAvatar?.avatar_type) {
			await tx
				.prepare(
					"UPDATE users SET avatar_type = ?, avatar_ref = ?, avatar_updated_at = ? WHERE id = ?"
				)
				.bind(
					newAvatar.avatar_type,
					newAvatar.avatar_ref ?? null,
					newAvatar.avatar_updated_at ?? null,
					oldId
				)
				.run()
		}

		if (oldLink) {
			await tx
				.prepare("UPDATE discord_links SET key_id = ? WHERE key_id = ?")
				.bind(newKey, oldKey)
				.run()
		}

		await tx
			.prepare(
				`UPDATE votes v SET is_self_vote = CASE WHEN l.submitter_id = v.user_id THEN 1 ELSE 0 END
				 FROM lyrics l WHERE l.id = v.lyrics_id AND (v.user_id = ? OR l.submitter_id = ?)`
			)
			.bind(oldId, oldId)
			.run()

		if (newId !== null) await updateReputations({ ...env, DB: tx }, [oldId])

		await tx
			.prepare(
				`UPDATE users SET
					avg_vote = COALESCE((SELECT AVG(vote)::float8 FROM votes WHERE user_id = ?), 0),
					vote_count = (SELECT COUNT(*)::int FROM votes WHERE user_id = ?)
				 WHERE id = ?`
			)
			.bind(oldId, oldId, oldId)
			.run()

		moved.collisionsDropped =
			voteCollisions + reportCollisions + reqCollisions + contribCollisions + badgeCollisions

		await tx
			.prepare(
				`UPDATE migration_requests SET
					status = 'committed',
					moved_submissions = ?, moved_votes = ?, moved_reports = ?, moved_fulfillments = ?,
					collisions_dropped = ?, snapshot = ?::jsonb, updated_at = ?
				 WHERE id = ?`
			)
			.bind(
				moved.submissions,
				moved.votes,
				moved.reports,
				moved.fulfillments,
				moved.collisionsDropped,
				JSON.stringify(snapshot),
				now(),
				migrationId
			)
			.run()

		return { moved, snapshot, affectedLyricsIds, affectedVideoIds, affectedProviderEntryIds }
	})
}

export interface MigrationAuditRow {
	id: number
	session_id: string | null
	discord_id: string
	old_key: string
	new_key: string
	status: "preview" | "committed" | "failed"
	moved_submissions: number
	moved_votes: number
	moved_reports: number
	moved_fulfillments: number
	collisions_dropped: number
	snapshot: MigrationSnapshot | null
	error: string | null
	created_at: number
	updated_at: number
}

export async function createPreviewAudit(
	env: Env,
	params: {
		sessionId: string
		discordId: string
		oldKey: string
		newKey: string
		counts: MigrationCounts
	}
): Promise<number> {
	const { sessionId, discordId, oldKey, newKey, counts } = params
	const row = await env.DB.prepare(
		`INSERT INTO migration_requests
			(session_id, discord_id, old_key, new_key, status,
			 moved_submissions, moved_votes, moved_reports, moved_fulfillments, collisions_dropped)
		 VALUES (?, ?, ?, ?, 'preview', ?, ?, ?, ?, ?)
		 RETURNING id`
	)
		.bind(
			sessionId,
			discordId,
			oldKey,
			newKey,
			counts.submissions,
			counts.votes,
			counts.reports,
			counts.fulfillments,
			counts.collisions
		)
		.first<{ id: number }>()
	// migration_requests.id is BIGSERIAL; node-postgres returns bigint as a string.
	return Number(row!.id)
}

export async function markAuditFailed(env: Env, id: number, error: string): Promise<void> {
	await env.DB.prepare(
		"UPDATE migration_requests SET status = 'failed', error = ?, updated_at = " +
			"EXTRACT(EPOCH FROM NOW())::INTEGER WHERE id = ? AND status <> 'committed'"
	)
		.bind(error, id)
		.run()
}

// Marks a committed migration as reverted by clearing its now-consumed snapshot,
// so it is no longer offered for undo and reads as reverted in the history.
export async function markAuditReverted(env: Env, id: number): Promise<void> {
	await env.DB.prepare(
		"UPDATE migration_requests SET snapshot = NULL, updated_at = EXTRACT(EPOCH FROM NOW())::INTEGER WHERE id = ?"
	)
		.bind(id)
		.run()
}

export async function getAudit(env: Env, id: number): Promise<MigrationAuditRow | null> {
	const row = await env.DB.prepare("SELECT * FROM migration_requests WHERE id = ?")
		.bind(id)
		.first<MigrationAuditRow>()
	// migration_requests.id is BIGSERIAL; node-postgres returns bigint as a string.
	return row ? { ...row, id: Number(row.id) } : null
}

export type MigrationAuditSummary = Omit<MigrationAuditRow, "snapshot"> & { hasSnapshot: boolean }

// Recent audit rows for the history view, newest first, without the heavy snapshot.
export async function listAudits(env: Env, limit: number): Promise<MigrationAuditSummary[]> {
	const { results } = await env.DB.prepare(
		`SELECT id, session_id, discord_id, old_key, new_key, status,
			moved_submissions, moved_votes, moved_reports, moved_fulfillments, collisions_dropped,
			error, created_at, updated_at, (snapshot IS NOT NULL) AS "hasSnapshot"
		 FROM migration_requests ORDER BY id DESC LIMIT ?`
	)
		.bind(limit)
		.all<MigrationAuditSummary>()
	return results.map((r) => ({ ...r, id: Number(r.id) }))
}

interface SnapUser {
	id: number
	key_id: string
	reputation: number
	vote_count: number
	avg_vote: number
	created_at: number
	nickname: string | null
	nickname_updated_at: number | null
	avatar_type?: string | null
	avatar_ref?: string | null
	avatar_updated_at?: number | null
	votes_discounted_at?: number | null
	vote_strike_id?: number | null
	notifications_seen_at?: number
	notify_discord?: boolean
}

interface StrikeMark {
	votes_discounted_at: number | null
	vote_strike_id: number | null
}

const strikeMarkOf = (user: SnapUser | undefined): StrikeMark => ({
	votes_discounted_at: user?.votes_discounted_at ?? null,
	vote_strike_id: user?.vote_strike_id ?? null,
})

const sameStrikeMark = (a: StrikeMark, b: StrikeMark): boolean =>
	a.votes_discounted_at === b.votes_discounted_at && a.vote_strike_id === b.vote_strike_id

// Discounted beats cleared beats clean; the earliest discount wins, ties keep the survivor's.
function survivingStrikeMark(survivor: StrikeMark, merged: StrikeMark): StrikeMark {
	const discounted = [survivor, merged].filter((m) => m.votes_discounted_at !== null)
	if (discounted.length > 0) {
		return discounted.reduce((earliest, m) =>
			(m.votes_discounted_at ?? 0) < (earliest.votes_discounted_at ?? 0) ? m : earliest
		)
	}
	return survivor.vote_strike_id !== null ? survivor : merged
}

interface SnapStrikeHold {
	strike_id: number
	user_id: number
	acted: boolean
	released: boolean
	acted_at?: number | null
	released_at?: number | null
}

interface SnapVoteStrike {
	id: number
	submitter_id: number
	undone_by: number | null
}
interface SnapDiscord {
	discord_id: string
	key_id: string
	discord_username: string | null
	discord_avatar?: string | null
	linked_at: number
}
interface SnapVote {
	id: number
	lyrics_id: number
	user_id: number
	vote: number
	is_self_vote: number
	created_at: number
	first_cast_at?: number
	counts_at?: number | null
}
interface SnapBudgetEntry {
	user_id: number
	entry_kind?: "lyric" | "provider"
	lyrics_id: number | null
	provider_entry_id?: number | null
	direction: number
	first_at: number
	counts_at: number | null
}
interface SnapProviderVote {
	id: number
	entry_id: number
	user_id: number
	vote: number
	provider: string
	created_at: number
	first_cast_at: number
	counts_at: number | null
}
interface SnapProviderReport {
	id: number
	entry_id: number
	user_id: number
	provider: string
	reason: string
	details: string | null
	created_at: number
}
interface SnapReport {
	id: number
	lyrics_id: number
	user_id: number
	reason: string
	details: string | null
	created_at: number
}
interface SnapLyrics {
	id: number
	submitter_id: number | null
	deleted_by_user_id: number | null
}
interface SnapFulfillment {
	id: number
	submitter_id: number | null
}
interface SnapRevision {
	id: number
	author_id: number | null
	reviewed_by: number | null
}
interface SnapRequest {
	id: number
	video_id: string
	requester_id: string
	requester_type: string
	weight: number
	created_at: number
}
interface SnapContributionEvent {
	id: number
	user_id: number
	delta: number
	kind: string
	ref_type: string
	ref_id: number
	created_at: number
}
interface SnapNotification {
	id: number | string
	user_id: number
	kind: string
	ref_id: number | string
	actor_id: number | null
	lyrics_id: number | null
	data: unknown
	created_at: number
	discord_sent_at: number | null
}
interface SnapSupporter {
	id: number
	user_id: number
}
interface SnapCommitteeMember {
	user_id: number
	added_at: number
	added_by: string | null
	is_admin?: boolean
}
interface SnapCouncilEvent {
	id: number
	actor_id: number | null
	subject_user_id: number | null
}
interface SnapCouncilBookmark {
	id: number
	user_id: number
}
interface SnapApplicantOpinion {
	exam_session_id: number | string
	user_id: number
	stance: string
	note: string | null
	updated_at: number
}
interface SnapMetadataProposal {
	id: number
	proposer_id: number
}
interface SnapMetadataVote {
	proposal_id: number
	voter_id: number
	approve: boolean
	created_at: number
}
interface SnapReportCaseVote {
	case_id: number
	voter_id: number
	remove: boolean
	note: string | null
	created_at: number
}
interface SnapExamDecision {
	id: number | string
	decided_by_user_id: number | null
}
interface SnapBoost {
	id: number
	booster_id: number
}
interface SnapRejection {
	id: number
	rejected_by: number
}
interface SnapCommitteeApproval {
	id: number
	committee_approved_by: number
}
interface SnapBadgeAward {
	id: number
	user_id: number
	badge_key: string
	tier: number | null
	awarded_at: number
	context: string | null
}

// Restores lyrics by UPDATE, never DELETE: deleting a lyric cascades to its votes/reports.
export async function restoreFromSnapshot(
	env: Env,
	migrationId: number
): Promise<
	| { restored: true; keptWithdrawn?: number[] }
	| { error: "NOT_FOUND" | "NOT_COMMITTED" | "HAS_INTERIM_ACTIVITY" }
> {
	const audit = await getAudit(env, migrationId)
	if (!audit) return { error: "NOT_FOUND" }
	if (audit.status !== "committed" || !audit.snapshot) return { error: "NOT_COMMITTED" }

	const snap = audit.snapshot
	const oldKey = audit.old_key
	const newKey = audit.new_key
	const users = snap.users as SnapUser[]
	const oldSnap = users.find((u) => u.key_id === oldKey)
	const newSnap = users.find((u) => u.key_id === newKey)
	if (!oldSnap) return { error: "NOT_COMMITTED" }
	const ids = newSnap ? [oldSnap.id, newSnap.id] : [oldSnap.id]

	return env.DB.transaction(async (tx) => {
		const snapVoteIds = new Set((snap.votes as SnapVote[]).map((v) => v.id))
		const snapReportIds = new Set((snap.reports as SnapReport[]).map((r) => r.id))
		const snapLyricsIds = new Set((snap.lyrics as SnapLyrics[]).map((l) => l.id))
		const snapFulfillmentIds = new Set(
			(snap.request_fulfillments as SnapFulfillment[]).map((f) => f.id)
		)
		const snapRequestIds = new Set((snap.lyrics_requests as SnapRequest[]).map((r) => r.id))
		const snapRevisions = snap.lyric_revisions as SnapRevision[] | undefined
		const snapRevisionIds = new Set(snapRevisions?.map((r) => r.id))
		const snapBoosts = snap.boosts as SnapBoost[] | undefined
		const snapBoostIds = new Set(snapBoosts?.map((b) => b.id))
		const snapRejections = snap.rejections as SnapRejection[] | undefined
		const snapRejectionIds = new Set(snapRejections?.map((r) => r.id))
		const snapApprovals = snap.committee_approvals as SnapCommitteeApproval[] | undefined
		const snapApprovalIds = new Set(snapApprovals?.map((a) => a.id))
		const snapEvents = snap.council_events as SnapCouncilEvent[] | undefined
		const snapEventIds = new Set(snapEvents?.map((e) => e.id))
		const snapBookmarks = snap.council_bookmarks as SnapCouncilBookmark[] | undefined
		const snapBookmarkIds = new Set(snapBookmarks?.map((b) => b.id))
		const snapOpinions = snap.applicant_opinions as SnapApplicantOpinion[] | undefined
		const snapDecisions = snap.exam_decisions as SnapExamDecision[] | undefined
		const snapProposals = snap.metadata_proposals as SnapMetadataProposal[] | undefined
		const snapMetadataVotes = snap.metadata_votes as SnapMetadataVote[] | undefined
		const snapReportCaseVotes = snap.report_case_votes as SnapReportCaseVote[] | undefined
		const currentVotes = await all<{ id: number }>(
			tx,
			"SELECT id FROM votes WHERE user_id = ANY(?)",
			[ids]
		)
		const currentReports = await all<{ id: number }>(
			tx,
			"SELECT id FROM reports WHERE user_id = ANY(?)",
			[ids]
		)
		const currentLyrics = await all<{ id: number }>(
			tx,
			"SELECT id FROM lyrics WHERE submitter_id = ANY(?)",
			[ids]
		)
		const currentFulfillments = await all<{ id: number }>(
			tx,
			"SELECT id FROM request_fulfillments WHERE submitter_id = ANY(?)",
			[ids]
		)
		const currentRequests = await all<{ id: number }>(
			tx,
			"SELECT id FROM lyrics_requests WHERE requester_id = ANY(?)",
			[[oldKey, newKey]]
		)
		const currentRevisions = snapRevisions
			? await all<{ id: number }>(
					tx,
					"SELECT id FROM lyric_revisions WHERE author_id = ANY(?) OR reviewed_by = ANY(?)",
					[ids, ids]
				)
			: []
		const currentBoosts = snapBoosts
			? await all<{ id: number }>(tx, "SELECT id FROM boosts WHERE booster_id = ANY(?)", [ids])
			: []
		const currentRejections = snapRejections
			? await all<{ id: number }>(tx, "SELECT id FROM rejections WHERE rejected_by = ANY(?)", [ids])
			: []
		const currentApprovals = snapApprovals
			? await all<{ id: number }>(
					tx,
					"SELECT id FROM lyrics WHERE committee_approved_by = ANY(?)",
					[ids]
				)
			: []
		const currentEvents = snapEvents
			? await all<{ id: number }>(
					tx,
					"SELECT id FROM council_events WHERE actor_id = ANY(?) OR subject_user_id = ANY(?)",
					[ids, ids]
				)
			: []
		const currentBookmarks = snapBookmarks
			? await all<{ id: number }>(tx, "SELECT id FROM council_bookmarks WHERE user_id = ANY(?)", [
					ids,
				])
			: []
		const snapStrikes = snap.vote_strikes as SnapVoteStrike[] | undefined
		const snapStrikeIds = new Set(snapStrikes?.map((s) => s.id))
		const currentStrikes = snapStrikes
			? await all<{ id: number }>(
					tx,
					"SELECT id FROM vote_strikes WHERE submitter_id = ANY(?) OR undone_by = ANY(?)",
					[ids, ids]
				)
			: []
		const survivorMark = snapStrikes
			? await tx
					.prepare("SELECT votes_discounted_at, vote_strike_id FROM users WHERE id = ?")
					.bind(oldSnap.id)
					.first<StrikeMark>()
			: null
		const markChanged =
			survivorMark !== null &&
			!sameStrikeMark(
				survivorMark,
				survivingStrikeMark(strikeMarkOf(oldSnap), strikeMarkOf(newSnap))
			)
		if (
			markChanged ||
			currentStrikes.some((s) => !snapStrikeIds.has(s.id)) ||
			currentEvents.some((e) => !snapEventIds.has(e.id)) ||
			currentBookmarks.some((b) => !snapBookmarkIds.has(b.id)) ||
			currentVotes.some((v) => !snapVoteIds.has(v.id)) ||
			currentReports.some((r) => !snapReportIds.has(r.id)) ||
			currentLyrics.some((l) => !snapLyricsIds.has(l.id)) ||
			currentFulfillments.some((f) => !snapFulfillmentIds.has(f.id)) ||
			currentRequests.some((r) => !snapRequestIds.has(r.id)) ||
			currentRevisions.some((r) => !snapRevisionIds.has(r.id)) ||
			currentBoosts.some((b) => !snapBoostIds.has(b.id)) ||
			currentRejections.some((r) => !snapRejectionIds.has(r.id)) ||
			currentApprovals.some((a) => !snapApprovalIds.has(a.id))
		) {
			return { error: "HAS_INTERIM_ACTIVITY" } as const
		}

		await tx
			.prepare(
				"UPDATE users SET key_id = ?, reputation = ?, vote_count = ?, avg_vote = ?, nickname = ?, nickname_updated_at = ?, avatar_type = ?, avatar_ref = ?, avatar_updated_at = ? WHERE id = ?"
			)
			.bind(
				oldSnap.key_id,
				oldSnap.reputation,
				oldSnap.vote_count,
				oldSnap.avg_vote,
				oldSnap.nickname,
				oldSnap.nickname_updated_at,
				oldSnap.avatar_type ?? null,
				oldSnap.avatar_ref ?? null,
				oldSnap.avatar_updated_at ?? null,
				oldSnap.id
			)
			.run()

		if (newSnap) {
			await tx
				.prepare(
					"INSERT INTO users (id, key_id, reputation, vote_count, avg_vote, created_at, nickname, nickname_updated_at, avatar_type, avatar_ref, avatar_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
				)
				.bind(
					newSnap.id,
					newSnap.key_id,
					newSnap.reputation,
					newSnap.vote_count,
					newSnap.avg_vote,
					newSnap.created_at,
					newSnap.nickname,
					newSnap.nickname_updated_at,
					newSnap.avatar_type ?? null,
					newSnap.avatar_ref ?? null,
					newSnap.avatar_updated_at ?? null
				)
				.run()
		}

		if (snapStrikes) {
			for (const u of newSnap ? [oldSnap, newSnap] : [oldSnap]) {
				const mark = strikeMarkOf(u)
				await tx
					.prepare("UPDATE users SET votes_discounted_at = ?, vote_strike_id = ? WHERE id = ?")
					.bind(mark.votes_discounted_at, mark.vote_strike_id, u.id)
					.run()
			}
			for (const s of snapStrikes) {
				await tx
					.prepare("UPDATE vote_strikes SET submitter_id = ?, undone_by = ? WHERE id = ?")
					.bind(s.submitter_id, s.undone_by, s.id)
					.run()
			}
		}

		const snapHolds = snap.vote_strike_holds as SnapStrikeHold[] | undefined
		if (snapHolds) {
			await tx.prepare("DELETE FROM vote_strike_holds WHERE user_id = ANY(?)").bind(ids).run()
			for (const h of snapHolds) {
				await tx
					.prepare(
						`INSERT INTO vote_strike_holds (strike_id, user_id, acted, released, acted_at, released_at)
						VALUES (?, ?, ?, ?, ?, ?)`
					)
					.bind(
						h.strike_id,
						h.user_id,
						h.acted,
						h.released,
						h.acted_at ?? null,
						h.released_at ?? null
					)
					.run()
			}
		}

		await tx.prepare("DELETE FROM discord_links WHERE key_id = ANY(?)").bind([oldKey, newKey]).run()
		for (const d of snap.discord_links as SnapDiscord[]) {
			await tx
				.prepare(
					"INSERT INTO discord_links (discord_id, key_id, discord_username, discord_avatar, linked_at) VALUES (?, ?, ?, ?, ?)"
				)
				.bind(d.discord_id, d.key_id, d.discord_username, d.discord_avatar ?? null, d.linked_at)
				.run()
		}

		await tx.prepare("DELETE FROM votes WHERE user_id = ANY(?)").bind(ids).run()
		for (const v of snap.votes as SnapVote[]) {
			await tx
				.prepare(
					"INSERT INTO votes (id, lyrics_id, user_id, vote, is_self_vote, created_at, first_cast_at, counts_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
				)
				.bind(
					v.id,
					v.lyrics_id,
					v.user_id,
					v.vote,
					v.is_self_vote,
					v.created_at,
					v.first_cast_at ?? v.created_at,
					v.counts_at ?? null
				)
				.run()
		}

		const snapLedger = snap.vote_budget_ledger as SnapBudgetEntry[] | undefined
		if (snapLedger) {
			await tx.prepare("DELETE FROM vote_budget_ledger WHERE user_id = ANY(?)").bind(ids).run()
			for (const b of snapLedger) {
				await tx
					.prepare(
						`INSERT INTO vote_budget_ledger
							(user_id, entry_kind, lyrics_id, provider_entry_id, direction, first_at, counts_at)
						VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
					)
					.bind(
						b.user_id,
						b.entry_kind ?? "lyric",
						b.lyrics_id,
						b.provider_entry_id ?? null,
						b.direction,
						b.first_at,
						b.counts_at
					)
					.run()
			}
		}

		const snapProviderVotes = snap.provider_votes as SnapProviderVote[] | undefined
		if (snapProviderVotes) {
			const dropped = await tx
				.prepare("DELETE FROM provider_votes WHERE user_id = ANY(?) RETURNING entry_id")
				.bind(ids)
				.all<{ entry_id: number }>()
			// The score cron's safety net rescores every entry whose votes changed hands back.
			await markProviderEntriesStale(tx, [
				...new Set([...entryIdsOf(dropped.results), ...entryIdsOf(snapProviderVotes)]),
			])
			for (const v of snapProviderVotes) {
				await tx
					.prepare(
						`INSERT INTO provider_votes
							(id, entry_id, user_id, vote, provider, created_at, first_cast_at, counts_at)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
					)
					.bind(
						v.id,
						v.entry_id,
						v.user_id,
						v.vote,
						v.provider,
						v.created_at,
						v.first_cast_at,
						v.counts_at
					)
					.run()
			}
		}

		const snapProviderReports = snap.provider_reports as SnapProviderReport[] | undefined
		if (snapProviderReports) {
			await tx.prepare("DELETE FROM provider_reports WHERE user_id = ANY(?)").bind(ids).run()
			for (const r of snapProviderReports) {
				await tx
					.prepare(
						`INSERT INTO provider_reports (id, entry_id, user_id, provider, reason, details, created_at)
						VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
					)
					.bind(r.id, r.entry_id, r.user_id, r.provider, r.reason, r.details, r.created_at)
					.run()
			}
		}

		await tx.prepare("DELETE FROM reports WHERE user_id = ANY(?)").bind(ids).run()
		for (const r of snap.reports as SnapReport[]) {
			await tx
				.prepare(
					"INSERT INTO reports (id, lyrics_id, user_id, reason, details, created_at) VALUES (?, ?, ?, ?, ?, ?)"
				)
				.bind(r.id, r.lyrics_id, r.user_id, r.reason, r.details, r.created_at)
				.run()
		}

		for (const l of snap.lyrics as SnapLyrics[]) {
			await tx
				.prepare("UPDATE lyrics SET submitter_id = ?, deleted_by_user_id = ? WHERE id = ?")
				.bind(l.submitter_id, l.deleted_by_user_id, l.id)
				.run()
		}

		for (const r of snapRevisions ?? []) {
			await tx
				.prepare("UPDATE lyric_revisions SET author_id = ?, reviewed_by = ? WHERE id = ?")
				.bind(r.author_id, r.reviewed_by, r.id)
				.run()
		}

		const keptWithdrawn: number[] = []
		for (const entry of snap.withdrawn_suggestions ?? []) {
			const withdrawn = typeof entry === "number" ? { id: entry, albumInherited: null } : entry
			if (!(await restoreWithdrawnSuggestion(tx, withdrawn))) keptWithdrawn.push(withdrawn.id)
		}

		for (const f of snap.request_fulfillments as SnapFulfillment[]) {
			await tx
				.prepare("UPDATE request_fulfillments SET submitter_id = ? WHERE id = ?")
				.bind(f.submitter_id, f.id)
				.run()
		}

		await tx
			.prepare("DELETE FROM lyrics_requests WHERE requester_id = ANY(?)")
			.bind([oldKey, newKey])
			.run()
		for (const rq of snap.lyrics_requests as SnapRequest[]) {
			await tx
				.prepare(
					"INSERT INTO lyrics_requests (id, video_id, requester_id, requester_type, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)"
				)
				.bind(rq.id, rq.video_id, rq.requester_id, rq.requester_type, rq.weight, rq.created_at)
				.run()
		}

		// Derived state: interim rows are dropped and re-derived by the XP and badge backfills.
		const snapContribs = snap.contribution_events as SnapContributionEvent[] | undefined
		if (snapContribs) {
			await tx.prepare("DELETE FROM contribution_events WHERE user_id = ANY(?)").bind(ids).run()
			for (const e of snapContribs) {
				await tx
					.prepare(
						"INSERT INTO contribution_events (id, user_id, delta, kind, ref_type, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
					)
					.bind(e.id, e.user_id, e.delta, e.kind, e.ref_type, e.ref_id, e.created_at)
					.run()
			}
		}

		const snapNotifications = snap.notifications as SnapNotification[] | undefined
		if (snapNotifications) {
			const survivor = await tx
				.prepare("SELECT notify_discord FROM users WHERE id = ?")
				.bind(oldSnap.id)
				.first<{ notify_discord: boolean }>()
			for (const u of newSnap ? [oldSnap, newSnap] : [oldSnap]) {
				await tx
					.prepare("UPDATE users SET notifications_seen_at = ?, notify_discord = ? WHERE id = ?")
					.bind(
						u.notifications_seen_at ?? 0,
						(u.notify_discord ?? false) && (survivor?.notify_discord ?? false),
						u.id
					)
					.run()
			}
			for (const n of snapNotifications) {
				await tx
					.prepare("UPDATE notifications SET user_id = ?, actor_id = ? WHERE id = ?")
					.bind(n.user_id, n.actor_id, n.id)
					.run()
				await tx
					.prepare(
						`INSERT INTO notifications (id, user_id, kind, ref_id, actor_id, lyrics_id, data, created_at, discord_sent_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)
						 ON CONFLICT DO NOTHING`
					)
					.bind(
						n.id,
						n.user_id,
						n.kind,
						n.ref_id,
						n.actor_id,
						n.lyrics_id,
						JSON.stringify(n.data),
						n.created_at,
						n.discord_sent_at
					)
					.run()
			}
		}

		const snapBadges = snap.badge_awards as SnapBadgeAward[] | undefined
		if (snapBadges) {
			await tx.prepare("DELETE FROM badge_awards WHERE user_id = ANY(?)").bind(ids).run()
			for (const b of snapBadges) {
				await tx
					.prepare(
						"INSERT INTO badge_awards (id, user_id, badge_key, tier, awarded_at, context) VALUES (?, ?, ?, ?, ?, ?)"
					)
					.bind(b.id, b.user_id, b.badge_key, b.tier, b.awarded_at, b.context)
					.run()
			}
		}

		const snapSupporters = snap.supporters as SnapSupporter[] | undefined
		if (snapSupporters) {
			for (const r of snapSupporters) {
				await tx
					.prepare("UPDATE supporters SET user_id = ? WHERE id = ?")
					.bind(r.user_id, r.id)
					.run()
			}
		}

		const snapCommittee = snap.committee_members as SnapCommitteeMember[] | undefined
		if (snapCommittee) {
			await tx.prepare("DELETE FROM committee_members WHERE user_id = ANY(?)").bind(ids).run()
			for (const c of snapCommittee) {
				await tx
					.prepare(
						"INSERT INTO committee_members (user_id, added_at, added_by, is_admin) VALUES (?, ?, ?, ?)"
					)
					.bind(c.user_id, c.added_at, c.added_by, c.is_admin ?? false)
					.run()
			}
		}

		for (const b of snapBoosts ?? []) {
			await tx
				.prepare("UPDATE boosts SET booster_id = ? WHERE id = ?")
				.bind(b.booster_id, b.id)
				.run()
		}

		for (const r of snapRejections ?? []) {
			await tx
				.prepare("UPDATE rejections SET rejected_by = ? WHERE id = ?")
				.bind(r.rejected_by, r.id)
				.run()
		}

		for (const a of snapApprovals ?? []) {
			await tx
				.prepare("UPDATE lyrics SET committee_approved_by = ? WHERE id = ?")
				.bind(a.committee_approved_by, a.id)
				.run()
		}

		for (const e of snapEvents ?? []) {
			await tx
				.prepare("UPDATE council_events SET actor_id = ?, subject_user_id = ? WHERE id = ?")
				.bind(e.actor_id, e.subject_user_id, e.id)
				.run()
		}

		for (const b of snapBookmarks ?? []) {
			await tx
				.prepare("UPDATE council_bookmarks SET user_id = ? WHERE id = ?")
				.bind(b.user_id, b.id)
				.run()
		}

		if (snapOpinions) {
			await tx.prepare("DELETE FROM applicant_opinions WHERE user_id = ANY(?)").bind(ids).run()
			for (const o of snapOpinions) {
				await tx
					.prepare(
						"INSERT INTO applicant_opinions (exam_session_id, user_id, stance, note, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING"
					)
					.bind(o.exam_session_id, o.user_id, o.stance, o.note, o.updated_at)
					.run()
			}
		}

		for (const p of snapProposals ?? []) {
			await tx
				.prepare("UPDATE metadata_proposals SET proposer_id = ? WHERE id = ?")
				.bind(p.proposer_id, p.id)
				.run()
		}

		if (snapMetadataVotes) {
			await tx.prepare("DELETE FROM metadata_votes WHERE voter_id = ANY(?)").bind(ids).run()
			for (const v of snapMetadataVotes) {
				await tx
					.prepare(
						"INSERT INTO metadata_votes (proposal_id, voter_id, approve, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING"
					)
					.bind(v.proposal_id, v.voter_id, v.approve, v.created_at)
					.run()
			}
		}

		if (snapReportCaseVotes) {
			await tx.prepare("DELETE FROM report_case_votes WHERE voter_id = ANY(?)").bind(ids).run()
			for (const v of snapReportCaseVotes) {
				await tx
					.prepare(
						"INSERT INTO report_case_votes (case_id, voter_id, remove, note, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING"
					)
					.bind(v.case_id, v.voter_id, v.remove, v.note, v.created_at)
					.run()
			}
		}

		for (const d of snapDecisions ?? []) {
			await tx
				.prepare("UPDATE exam_session SET decided_by_user_id = ? WHERE id = ?")
				.bind(d.decided_by_user_id, d.id)
				.run()
		}

		return keptWithdrawn.length > 0
			? { restored: true as const, keptWithdrawn }
			: { restored: true as const }
	})
}
