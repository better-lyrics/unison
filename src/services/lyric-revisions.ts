import { config } from "@/config"
import { aiFlag } from "@/db/ai-songs"
import { isBanned } from "@/db/bans"
import { isCommittee } from "@/db/committee"
import { releaseBookmarksForItem } from "@/db/council-bookmarks"
import { type CouncilSource, recordCouncilEvent } from "@/db/council-events"
import {
	type LyricRevisionState,
	type RevisionRow,
	countRecentRevisions,
	ensureBaseRevision,
	getPendingRevisionRow,
	getPreviouslyLiveRow,
	getRevisionRow,
	getRevisionSummary,
	insertRevision,
	isPublicRevision,
	listPendingRevisionRows,
	listRevisionSummaries,
	loadLyricState,
	lockRevisionAuthor,
	recordReview,
	retireLiveRevision,
	revisionAuthor,
	revisionFingerprint,
	revisionLines,
	setAnchorRevision,
	setCurrentRevision,
	setRevisionStatus,
	supersedePending,
} from "@/db/lyric-revisions"
import { invalidateCacheForLyric, isLyricReadable } from "@/db/lyrics"
import { notify } from "@/db/notifications"
import { type SuggestStanding, suggestStanding } from "@/db/suggest-standing"
import type { D1Compat } from "@/infra/database"
import { Logger } from "@/infra/logger"
import { type JevVerdict, disabledJevGate, jevLyricContext, runJevStep } from "@/services/jev-gate"
import type {
	DecisionRole,
	Env,
	FieldCheck,
	GateOutcome,
	LyricsFormat,
	PendingRevisionCard,
	PreviewResult,
	RevisionDetail,
	RevisionDiff,
	RevisionRateLimit,
	RevisionSummary,
} from "@/types"
import { ALBUM_HINT, isValidAlbum } from "@/utils/album"
import { decompressIfNeeded } from "@/utils/compression"
import { detectLanguage } from "@/utils/detect-language"
import { ErrorCode, buildError } from "@/utils/errors"
import { type LyricLine, extractComparableLines, isBodyLine } from "@/utils/extract-text"
import { sha256Hex } from "@/utils/hash"
import { ISRC_HINT, normalizeIsrc } from "@/utils/isrc"
import { LANGUAGE_HINT, isCuratedLanguage, isLanguageCode } from "@/utils/language-code"
import {
	type FieldChange,
	buildDiffRows,
	buildFieldRows,
	reviewDiff,
	showsLineChanges,
	unifiedDiff,
} from "@/utils/lyric-diff"
import { type DriftResult, measureDrift } from "@/utils/lyric-drift"
import { lyricFingerprint } from "@/utils/lyric-fingerprint"
import { decisionRole, isPatch, suggestionDecider } from "@/utils/lyric-patch"
import { decideOutcome } from "@/utils/revision-gate"
import { type ContentValidation, validateLyricContent } from "@/utils/validate-lyrics"

const log = new Logger("revisions")

export interface RevisionInput {
	lyrics: string
	format: LyricsFormat
	language?: string | null
	isrc?: string | null
	album?: string | null
	note?: string | null
}

interface RevertSource {
	revisionId: number
	language: string | null
	isrc: string | null
	album: string | null | undefined
}

interface Candidate {
	content: string
	format: LyricsFormat
	syncType: RevisionRow["sync_type"]
	language: string | null
	isrc: string | null
	album: string | null
}

interface Assessment {
	lyric: LyricRevisionState
	checks: FieldCheck[]
	failure: { code: ErrorCode; hint?: string } | null
	candidate: Candidate | null
	noChanges: boolean
	drift: DriftResult
	jevProbability: number | null
	outcome: GateOutcome
	rateLimit: RevisionRateLimit
	anchorLines: LyricLine[]
	candidateLines: LyricLine[]
	liveLines: LyricLine[]
	liveRevNo: number
	anchorRevNo: number
	fieldChanges: FieldChange[]
}

type AccessFailure = { ok: false; reason: "not_found" | "not_owner" }
type SuggestRefusal = { ok: false; reason: "needs_lyric" }

const NEEDS_LYRIC: SuggestRefusal = { ok: false, reason: "needs_lyric" }

export type SaveResult =
	| { ok: true; revision: RevisionSummary; decider?: DecisionRole }
	| AccessFailure
	| SuggestRefusal
	| { ok: false; reason: "rate_limited" | "no_changes" | "stale" | "pending_taken" }
	| { ok: false; reason: "invalid"; code: ErrorCode; hint?: string }

export type DecisionResult =
	| { ok: true; revision: RevisionSummary }
	| {
			ok: false
			reason:
				| "not_committee"
				| "not_found"
				| "already_decided"
				| "stale"
				| "own_patch"
				| "owner_window"
	  }

const NO_DRIFT: DriftResult = { text: 0, timing: 0, timingOffsetMs: 0 }
type JevStep =
	| { state: "disabled" }
	| { state: "skipped" }
	| { state: "checked"; verdict: JevVerdict }

const JEV_DISABLED: JevStep = { state: "disabled" }
const JEV_SKIPPED: JevStep = { state: "skipped" }

class UncheckedLiveEdit extends Error {}

class StaleDecision extends Error {}
const NOT_SAVABLE: GateOutcome = { goesLive: false, reason: null }

const joinText = (lines: LyricLine[]): string => lines.map((line) => line.text).join("\n")

interface ResolvedField {
	value: string | null
	valid: boolean
}

function resolveField(
	requested: string | null | undefined,
	current: string | null,
	reverted: string | null | undefined,
	accept: (value: string) => ResolvedField
): ResolvedField {
	if (requested === undefined) return { value: current, valid: true }
	const value = requested?.trim() || null
	if (value === null || value === current || value === reverted) return { value, valid: true }
	return accept(value)
}

const acceptLanguage = (value: string): ResolvedField => ({
	value,
	valid: isLanguageCode(value),
})

function acceptIsrc(value: string): ResolvedField {
	const normalized = normalizeIsrc(value)
	return normalized ? { value: normalized, valid: true } : { value, valid: false }
}

const acceptAlbum = (value: string): ResolvedField => ({ value, valid: isValidAlbum(value) })

type LiveDetails = Pick<Candidate, "language" | "isrc" | "album">

// Same as live means the same lyrics in every player: a file laid out differently is not an edit.
async function matchesLive(
	candidate: Candidate,
	live: RevisionRow,
	current: LiveDetails
): Promise<boolean> {
	if (
		candidate.language !== current.language ||
		candidate.isrc !== current.isrc ||
		candidate.album !== current.album
	) {
		return false
	}
	if (sha256Hex(candidate.content) === live.content_hash) return true
	const liveFingerprint = await revisionFingerprint(live.lyrics, live.format)
	return liveFingerprint === lyricFingerprint(candidate.content, candidate.format)
}

async function languageCheck(
	language: ResolvedField,
	plainText: string | null
): Promise<FieldCheck> {
	if (!language.valid) {
		return { field: "language", status: "bad", message: LANGUAGE_HINT }
	}
	if (language.value === null) {
		return { field: "language", status: "ok", message: "No language set." }
	}
	if (plainText) {
		const detected = await detectLanguage(plainText)
		const base = (code: string) => code.split("-")[0].toLowerCase()
		if (
			detected.language &&
			isCuratedLanguage(language.value) &&
			base(detected.language) !== base(language.value)
		) {
			return {
				field: "language",
				status: "warn",
				message: `The lyrics look like ${detected.language}, not ${language.value}.`,
				language: language.value,
				detectedLanguage: detected.language,
			}
		}
	}
	return {
		field: "language",
		status: "ok",
		message: `Language: ${language.value}.`,
		language: language.value,
	}
}

function isrcCheck(isrc: ResolvedField): FieldCheck {
	if (!isrc.valid) {
		return { field: "isrc", status: "bad", message: ISRC_HINT }
	}
	return {
		field: "isrc",
		status: "ok",
		message: isrc.value ? `ISRC: ${isrc.value}.` : "No ISRC set.",
	}
}

function albumCheck(album: ResolvedField): FieldCheck {
	if (!album.valid) {
		return { field: "album", status: "bad", message: ALBUM_HINT }
	}
	return {
		field: "album",
		status: "ok",
		message: album.value ? `Album: ${album.value}.` : "No album set.",
	}
}

function firstFailure(
	validated: ContentValidation,
	language: ResolvedField,
	isrc: ResolvedField,
	album: ResolvedField
): Assessment["failure"] {
	if (!validated.ok) return { code: validated.code, hint: validated.hint }
	if (!language.valid) return { code: ErrorCode.INVALID_PAYLOAD, hint: LANGUAGE_HINT }
	if (!isrc.valid) return { code: ErrorCode.INVALID_PAYLOAD, hint: ISRC_HINT }
	if (!album.valid) return { code: ErrorCode.INVALID_PAYLOAD, hint: ALBUM_HINT }
	return null
}

async function remainingEdits(
	db: D1Compat,
	lyricsId: number,
	userId: number,
	patch: boolean
): Promise<RevisionRateLimit> {
	const since = Math.floor(Date.now() / 1000) - config.revisions.windowSeconds
	const used = await countRecentRevisions(db, lyricsId, userId, patch, since)
	const lyricLimit = patch
		? config.revisions.patchesPerLyricPerWindow
		: config.revisions.perLyricPerWindow
	const userLimit = config.revisions.perUserPerWindow
	return {
		lyricRemaining: Math.max(0, lyricLimit - used.lyric),
		lyricLimit,
		userRemaining: Math.max(0, userLimit - used.user),
		userLimit,
	}
}

async function assess(
	db: D1Compat,
	lyricsId: number,
	userId: number,
	input: RevisionInput,
	lock: boolean,
	revert: RevertSource | null,
	jev: JevStep
): Promise<{ ok: true; assessment: Assessment } | AccessFailure> {
	const initial = await loadLyricState(db, lyricsId, lock)
	if (!initial || initial.deleted_at !== null) return { ok: false, reason: "not_found" }
	const patch = isPatch(userId, initial.submitter_id)
	if (revert && patch) return { ok: false, reason: "not_owner" }
	if (initial.current_revision_id === null) await ensureBaseRevision(db, lyricsId)
	const lyric =
		initial.current_revision_id === null ? await loadLyricState(db, lyricsId, false) : initial
	if (!lyric?.current_revision_id || !lyric.anchor_revision_id) {
		return { ok: false, reason: "not_found" }
	}

	const live = await getRevisionRow(db, lyricsId, lyric.current_revision_id)
	const anchor = await getRevisionRow(db, lyricsId, lyric.anchor_revision_id)
	if (!live || !anchor) return { ok: false, reason: "not_found" }

	const rateLimit = await remainingEdits(db, lyricsId, userId, patch)
	const validated = validateLyricContent(input.lyrics, input.format)
	const current = { language: live.language, isrc: live.isrc, album: lyric.album }
	const language = resolveField(input.language, current.language, revert?.language, acceptLanguage)
	const isrc = resolveField(input.isrc, current.isrc, revert?.isrc, acceptIsrc)
	const album = resolveField(input.album, current.album, revert?.album, acceptAlbum)

	const comparable = validated.ok
		? extractComparableLines(validated.lyrics, validated.format)
		: null
	const lines = comparable?.filter(isBodyLine) ?? null
	const checks: FieldCheck[] = [
		validated.ok
			? {
					field: "lyrics",
					status: "ok",
					message: `${validated.format.toUpperCase()}, ${validated.syncType}, ${lines?.length ?? 0} lines.`,
				}
			: {
					field: "lyrics",
					status: "bad",
					message: buildError(validated.code, validated.hint ? { hint: validated.hint } : undefined)
						.hint,
				},
		await languageCheck(language, lines ? joinText(lines) : null),
		isrcCheck(isrc),
		albumCheck(album),
	]

	const failure = firstFailure(validated, language, isrc, album)
	const anchorLines = comparable ? await revisionLines(anchor.lyrics, anchor.format) : []
	const liveLines =
		comparable && live.id !== anchor.id
			? await revisionLines(live.lyrics, live.format)
			: anchorLines
	const fieldChanges = (
		[
			["language", current.language, language],
			["isrc", current.isrc, isrc],
			["album", current.album, album],
		] as const
	)
		.filter(([, , resolved]) => resolved.valid)
		.map(([field, before, resolved]): FieldChange => ({ field, before, after: resolved.value }))

	if (!validated.ok || !lines || !comparable || failure) {
		return {
			ok: true,
			assessment: {
				lyric,
				checks,
				failure,
				candidate: null,
				noChanges: false,
				drift: NO_DRIFT,
				jevProbability: null,
				outcome: NOT_SAVABLE,
				rateLimit,
				anchorLines,
				candidateLines: comparable ?? [],
				liveLines,
				liveRevNo: live.rev_no,
				anchorRevNo: anchor.rev_no,
				fieldChanges,
			},
		}
	}

	const candidate: Candidate = {
		content: validated.lyrics,
		format: validated.format,
		syncType: validated.syncType,
		language: language.value,
		isrc: isrc.value,
		album: album.value,
	}
	const noChanges = await matchesLive(candidate, live, current)

	const drift = measureDrift(anchorLines, comparable)
	const outcome = decideOutcome({
		sealed: lyric.committee_approved_at !== null,
		jevFlagged: jev.state === "checked" && jev.verdict.flagged,
		textDrift: drift.text,
		timingDrift: drift.timing,
		patch,
	})

	return {
		ok: true,
		assessment: {
			lyric,
			checks,
			failure: null,
			candidate,
			noChanges,
			drift,
			jevProbability: jev.state === "checked" ? jev.verdict.probability : null,
			outcome,
			rateLimit,
			anchorLines,
			candidateLines: comparable,
			liveLines,
			liveRevNo: live.rev_no,
			anchorRevNo: anchor.rev_no,
			fieldChanges,
		},
	}
}

/** The cheap check before a preview: whether the edit would change anything on Unison at all. */
export async function compareWithLive(
	env: Env,
	lyricsId: number,
	userId: number,
	input: RevisionInput
): Promise<{ ok: true; same: boolean } | AccessFailure | SuggestRefusal> {
	const access = await editAccess(env, lyricsId, userId)
	if (access === "not_found") return { ok: false, reason: "not_found" }
	if (access === "needs_lyric") return NEEDS_LYRIC
	const initial = await loadLyricState(env.DB, lyricsId, false)
	if (!initial || initial.deleted_at !== null) return { ok: false, reason: "not_found" }
	if (initial.current_revision_id === null) await ensureBaseRevision(env.DB, lyricsId)
	const lyric =
		initial.current_revision_id === null ? await loadLyricState(env.DB, lyricsId, false) : initial
	const live = lyric?.current_revision_id
		? await getRevisionRow(env.DB, lyricsId, lyric.current_revision_id)
		: null
	if (!lyric || !live) return { ok: false, reason: "not_found" }

	const validated = validateLyricContent(input.lyrics, input.format)
	const current = { language: live.language, isrc: live.isrc, album: lyric.album }
	const language = resolveField(input.language, current.language, undefined, acceptLanguage)
	const isrc = resolveField(input.isrc, current.isrc, undefined, acceptIsrc)
	const album = resolveField(input.album, current.album, undefined, acceptAlbum)
	if (!validated.ok || !language.valid || !isrc.valid || !album.valid)
		return { ok: true, same: false }

	const candidate: Candidate = {
		content: validated.lyrics,
		format: validated.format,
		syncType: validated.syncType,
		language: language.value,
		isrc: isrc.value,
		album: album.value,
	}
	return { ok: true, same: await matchesLive(candidate, live, current) }
}

async function editAccess(
	env: Env,
	lyricsId: number,
	userId: number
): Promise<SuggestStanding | "not_found"> {
	const lyric = await loadLyricState(env.DB, lyricsId, false)
	if (!lyric || lyric.deleted_at !== null) return "not_found"
	if (!(await isLyricReadable(env.DB, lyricsId, userId))) return "not_found"
	if (!isPatch(userId, lyric.submitter_id)) return "allowed"
	return suggestStanding(env, userId)
}

export async function previewRevision(
	env: Env,
	lyricsId: number,
	userId: number,
	input: RevisionInput
): Promise<{ ok: true; preview: PreviewResult } | AccessFailure | SuggestRefusal> {
	const access = await editAccess(env, lyricsId, userId)
	if (access === "not_found") return { ok: false, reason: "not_found" }
	if (access === "needs_lyric") return NEEDS_LYRIC
	const result = await assess(env.DB, lyricsId, userId, input, false, null, JEV_SKIPPED)
	if (!result.ok) return result
	const a = result.assessment
	return {
		ok: true,
		preview: {
			checks: a.checks,
			drift: {
				text: a.drift.text,
				timing: a.drift.timing,
				timingOffsetMs: a.drift.timingOffsetMs,
				textLimit: config.revisions.textDriftLimit,
				timingLimit: config.revisions.timingDriftLimit,
				anchorRevNo: a.anchorRevNo,
			},
			outcome: a.outcome,
			noChanges: a.noChanges,
			rateLimit: a.rateLimit,
			diff: {
				rows: a.noChanges
					? []
					: [...buildDiffRows(a.liveLines, a.candidateLines), ...buildFieldRows(a.fieldChanges)],
				againstRevNo: a.liveRevNo,
			},
			noteMaxLength: config.revisions.maxNoteLength,
			ownerDecisionSec: config.revisions.ownerDecisionSec,
			...deciderFor(a, userId),
		},
	}
}

const hasRoom = (limit: RevisionRateLimit): boolean =>
	limit.lyricRemaining > 0 && limit.userRemaining > 0

const clearsGate = (outcome: GateOutcome): boolean =>
	outcome.goesLive || outcome.reason === "suggested"

const deciderFor = (a: Assessment, userId: number): { decider?: DecisionRole } =>
	isPatch(userId, a.lyric.submitter_id) && a.outcome !== NOT_SAVABLE
		? {
				decider: suggestionDecider(
					a.outcome.reason,
					a.lyric.committee_approved_at !== null,
					a.lyric.ownerless
				),
			}
		: {}

const needsJev = (a: Assessment): boolean =>
	a.candidate !== null &&
	!a.noChanges &&
	clearsGate(a.outcome) &&
	hasRoom(a.rateLimit) &&
	showsLineChanges(a.anchorLines, a.candidateLines)

async function pendingTaken(
	db: D1Compat,
	lyric: LyricRevisionState,
	userId: number
): Promise<boolean> {
	if (!isPatch(userId, lyric.submitter_id)) return false
	const pending = await getPendingRevisionRow(db, lyric.id)
	if (pending === null || pending.author_id === userId) return false
	return (
		pending.author_id === null ||
		pending.author_id === lyric.submitter_id ||
		!(await isBanned(db, pending.author_id))
	)
}

// Runs before the row lock so a slow TypeSafe call never holds it.
async function checkWithJev(
	env: Env,
	lyricsId: number,
	userId: number,
	input: RevisionInput,
	revert: RevertSource | null
): Promise<JevStep> {
	const gate = env.JEV ?? disabledJevGate
	if (gate === disabledJevGate) return JEV_DISABLED
	const result = await assess(env.DB, lyricsId, userId, input, false, revert, JEV_SKIPPED)
	if (!result.ok || !needsJev(result.assessment)) return JEV_SKIPPED
	if (await pendingTaken(env.DB, result.assessment.lyric, userId)) return JEV_SKIPPED
	const a = result.assessment
	const verdict = await runJevStep(gate, {
		lyricsId,
		song: a.lyric.song,
		artist: a.lyric.artist,
		diff: unifiedDiff(a.anchorLines, a.candidateLines, { before: "anchor", after: "edit" }),
		lyrics: jevLyricContext(a.anchorLines, a.candidateLines),
	})
	return { state: "checked", verdict }
}

async function commitRevision(
	env: Env,
	lyricsId: number,
	userId: number,
	input: RevisionInput,
	revert: RevertSource | null
): Promise<SaveResult> {
	const access = await editAccess(env, lyricsId, userId)
	if (access === "not_found") return { ok: false, reason: "not_found" }
	if (!revert) {
		if (access === "needs_lyric") return NEEDS_LYRIC
	}
	for (let attempt = 0; ; attempt++) {
		const jev = await checkWithJev(env, lyricsId, userId, input, revert)
		try {
			return await commitAssessed(env, lyricsId, userId, input, revert, jev)
		} catch (err) {
			if (!(err instanceof UncheckedLiveEdit)) throw err
			if (attempt >= config.revisions.staleSaveRetries) return { ok: false, reason: "stale" }
			log.info("lyric changed while saving, checking the edit again", { lyricsId, attempt })
		}
	}
}

async function commitAssessed(
	env: Env,
	lyricsId: number,
	userId: number,
	input: RevisionInput,
	revert: RevertSource | null,
	jev: JevStep
): Promise<SaveResult> {
	const result = await env.DB.transaction(async (tx): Promise<SaveResult> => {
		await lockRevisionAuthor(tx, userId)
		const assessed = await assess(tx, lyricsId, userId, input, true, revert, jev)
		if (!assessed.ok) return assessed
		const a = assessed.assessment
		if (!hasRoom(a.rateLimit)) {
			return { ok: false, reason: "rate_limited" }
		}
		if (a.failure || !a.candidate) {
			return {
				ok: false,
				reason: "invalid",
				code: a.failure?.code ?? ErrorCode.INVALID_PAYLOAD,
				hint: a.failure?.hint,
			}
		}
		if (a.noChanges) return { ok: false, reason: "no_changes" }
		if (await pendingTaken(tx, a.lyric, userId)) return { ok: false, reason: "pending_taken" }
		if (jev.state === "skipped" && needsJev(a)) throw new UncheckedLiveEdit()

		await supersedePending(tx, lyricsId)
		if (a.outcome.goesLive) await retireLiveRevision(tx, lyricsId)
		const revision = await insertRevision(tx, {
			lyricsId,
			content: a.candidate.content,
			format: a.candidate.format,
			syncType: a.candidate.syncType,
			language: a.candidate.language,
			isrc: a.candidate.isrc,
			album: a.candidate.album,
			authorId: userId,
			status: a.outcome.goesLive ? "live" : "pending",
			pendingReason: a.outcome.reason,
			textDrift: a.drift.text,
			timingDrift: a.drift.timing,
			jevProbability: a.jevProbability,
			revertsRevisionId: revert?.revisionId ?? null,
			authorNote: isPatch(userId, a.lyric.submitter_id) ? (input.note ?? null) : null,
		})
		if (a.outcome.goesLive) await setCurrentRevision(tx, revision)
		const owner = a.lyric.submitter_id
		if (revision.status === "pending" && owner !== null && isPatch(userId, owner)) {
			await notify(tx, {
				userId: owner,
				kind: "suggestion_new",
				refId: revision.id,
				actorId: userId,
				lyricsId,
				data: { revNo: revision.rev_no },
			})
		}
		const summary = await getRevisionSummary(tx, lyricsId, revision.id)
		return { ok: true, revision: summary!, ...deciderFor(a, userId) }
	})
	if (result.ok && result.revision.status === "live") {
		env.LOOKUP_PURGE?.enqueue([lyricsId])
		await invalidateCacheForLyric(env, lyricsId)
	}
	return result
}

export async function saveRevision(
	env: Env,
	lyricsId: number,
	userId: number,
	input: RevisionInput
): Promise<SaveResult> {
	return commitRevision(env, lyricsId, userId, input, null)
}

export async function revertToRevision(
	env: Env,
	lyricsId: number,
	userId: number,
	targetId: number
): Promise<SaveResult> {
	const target = await getRevisionRow(env.DB, lyricsId, targetId)
	if (!target || (target.status !== "live" && target.status !== "past")) {
		return { ok: false, reason: "not_found" }
	}
	const content = await decompressIfNeeded(target.lyrics)
	const album = target.album_known ? target.album : undefined
	return commitRevision(
		env,
		lyricsId,
		userId,
		{
			lyrics: content,
			format: target.format,
			language: target.language,
			isrc: target.isrc,
			album,
		},
		{ revisionId: target.id, language: target.language, isrc: target.isrc, album }
	)
}

export async function withdrawPending(
	env: Env,
	lyricsId: number,
	userId: number
): Promise<{ ok: true; revision: RevisionSummary } | AccessFailure> {
	return env.DB.transaction(async (tx) => {
		const lyric = await loadLyricState(tx, lyricsId, true)
		if (!lyric || lyric.deleted_at !== null) return { ok: false, reason: "not_found" } as const
		const pending = await getPendingRevisionRow(tx, lyricsId)
		if (!pending) return { ok: false, reason: "not_found" } as const
		if (pending.author_id !== userId) return { ok: false, reason: "not_owner" } as const
		await setRevisionStatus(tx, pending.id, "withdrawn")
		const revision = await getRevisionSummary(tx, lyricsId, pending.id)
		return { ok: true, revision: revision! } as const
	})
}

async function visibleLyric(
	env: Env,
	lyricsId: number,
	viewerId: number | null
): Promise<LyricRevisionState | null> {
	if (!(await isLyricReadable(env.DB, lyricsId, viewerId))) return null
	const lyric = await loadLyricState(env.DB, lyricsId, false)
	if (!lyric || lyric.deleted_at !== null) return null
	if (lyric.current_revision_id === null) await ensureBaseRevision(env.DB, lyricsId)
	return lyric
}

export async function listRevisions(
	env: Env,
	lyricsId: number,
	viewerId: number | null = null
): Promise<RevisionSummary[] | null> {
	if (!(await visibleLyric(env, lyricsId, viewerId))) return null
	return listRevisionSummaries(env.DB, lyricsId, viewerId)
}

export async function getRevisionDetail(
	env: Env,
	lyricsId: number,
	revisionId: number,
	viewerId: number | null = null
): Promise<RevisionDetail | null> {
	const lyric = await visibleLyric(env, lyricsId, viewerId)
	if (!lyric || !(await isPublicRevision(env.DB, lyricsId, revisionId, viewerId))) return null
	const row = await getRevisionRow(env.DB, lyricsId, revisionId)
	const summary = await getRevisionSummary(env.DB, lyricsId, revisionId)
	if (!row || !summary) return null
	return {
		...summary,
		lyrics: await decompressIfNeeded(row.lyrics),
		format: row.format,
		language: row.language,
		isrc: row.isrc,
		album: row.album_known ? row.album : lyric.album,
	}
}

export async function diffRevisions(
	env: Env,
	lyricsId: number,
	revisionId: number,
	againstId: number | null,
	viewerId: number | null = null
): Promise<RevisionDiff | null> {
	if (!(await visibleLyric(env, lyricsId, viewerId))) return null
	if (!(await isPublicRevision(env.DB, lyricsId, revisionId, viewerId))) return null
	if (againstId !== null && !(await isPublicRevision(env.DB, lyricsId, againstId, viewerId)))
		return null
	const target = await getRevisionRow(env.DB, lyricsId, revisionId)
	if (!target) return null
	const base =
		againstId === null
			? await getPreviouslyLiveRow(env.DB, lyricsId, target.rev_no)
			: await getRevisionRow(env.DB, lyricsId, againstId)
	if (againstId !== null && !base) return null
	if (!base) return { rows: [], againstRevNo: null }
	const albumKnown = base.album_known && target.album_known
	return {
		rows: [
			...buildDiffRows(
				await revisionLines(base.lyrics, base.format),
				await revisionLines(target.lyrics, target.format)
			),
			...buildFieldRows([
				{ field: "language", before: base.language, after: target.language },
				{ field: "isrc", before: base.isrc, after: target.isrc },
				...(albumKnown
					? [{ field: "album" as const, before: base.album, after: target.album }]
					: []),
			]),
		],
		againstRevNo: base.rev_no,
	}
}

interface DecisionLog {
	kind: "edit_approve" | "edit_reject"
	source: CouncilSource
	note: string | null
}

async function notifyDecision(
	tx: D1Compat,
	d: {
		lyric: LyricRevisionState
		revision: RevisionRow
		role: DecisionRole
		reviewerId: number
		log: DecisionLog
	}
): Promise<void> {
	const owner = d.lyric.submitter_id
	const author = d.revision.author_id
	if (author === null || !isPatch(author, owner)) return
	const approved = d.log.kind === "edit_approve"
	await notify(tx, {
		userId: author,
		kind: approved ? "suggestion_approved" : "suggestion_rejected",
		refId: d.revision.id,
		actorId: d.role === "council" ? null : d.reviewerId,
		lyricsId: d.lyric.id,
		data: {
			revNo: d.revision.rev_no,
			decidedBy: d.role,
			...(approved ? {} : { note: d.log.note }),
		},
	})
	if (owner !== null && d.role === "council" && d.reviewerId !== owner) {
		await notify(tx, {
			userId: owner,
			kind: "suggestion_council_decided",
			refId: d.revision.id,
			actorId: author,
			lyricsId: d.lyric.id,
			data: { revNo: d.revision.rev_no, outcome: approved ? "approved" : "rejected" },
		})
	}
}

async function decide(
	env: Env,
	lyricsId: number,
	revisionId: number,
	reviewerId: number,
	log: DecisionLog,
	apply: (tx: D1Compat, revision: RevisionRow, role: DecisionRole) => Promise<boolean>
): Promise<DecisionResult> {
	const isCouncil = await isCommittee(env, reviewerId)
	try {
		return await env.DB.transaction(async (tx): Promise<DecisionResult> => {
			const lyric = await loadLyricState(tx, lyricsId, true)
			if (!lyric || lyric.deleted_at !== null) return { ok: false, reason: "not_found" }
			const revision = await getRevisionRow(tx, lyricsId, revisionId)
			if (!revision) return { ok: false, reason: "not_found" }
			const decision = decisionRole({
				action: log.kind === "edit_approve" ? "approve" : "reject",
				reviewerId,
				isCouncil,
				submitterId: lyric.submitter_id,
				authorId: revision.author_id,
				reason: revision.pending_reason,
				sealed: lyric.committee_approved_at !== null,
				ownerless: lyric.ownerless,
				createdAt: revision.created_at,
				now: Math.floor(Date.now() / 1000),
			})
			if (!decision.ok && decision.reason !== "owner_window") return decision
			if (!(await isPublicRevision(tx, lyricsId, revisionId)))
				return { ok: false, reason: "not_found" }
			if (revision.status === "superseded" || revision.status === "withdrawn") {
				return { ok: false, reason: "stale" }
			}
			if (revision.status !== "pending") return { ok: false, reason: "already_decided" }
			if (!decision.ok) return decision
			if (!(await apply(tx, revision, decision.role))) throw new StaleDecision()
			await notifyDecision(tx, { lyric, revision, role: decision.role, reviewerId, log })
			if (decision.role === "owner") {
				const summary = await getRevisionSummary(tx, lyricsId, revisionId)
				return { ok: true, revision: summary! }
			}
			await recordCouncilEvent(tx, {
				actorId: reviewerId,
				kind: log.kind,
				source: log.source,
				lyricsId,
				refId: revision.id,
				note: log.note,
			})
			await releaseBookmarksForItem(tx, "edit", revision.id)
			const summary = await getRevisionSummary(tx, lyricsId, revisionId)
			return { ok: true, revision: summary! }
		})
	} catch (err) {
		if (err instanceof StaleDecision) return { ok: false, reason: "stale" }
		throw err
	}
}

export async function approveRevision(
	env: Env,
	lyricsId: number,
	revisionId: number,
	reviewerId: number,
	source: CouncilSource
): Promise<DecisionResult> {
	const log: DecisionLog = { kind: "edit_approve", source, note: null }
	const result = await decide(
		env,
		lyricsId,
		revisionId,
		reviewerId,
		log,
		async (tx, revision, role) => {
			await retireLiveRevision(tx, lyricsId)
			if (!(await recordReview(tx, revision.id, "live", reviewerId, null))) return false
			await setCurrentRevision(tx, revision)
			if (role === "council") await setAnchorRevision(tx, lyricsId, revision.id)
			return true
		}
	)
	if (result.ok) {
		env.LOOKUP_PURGE?.enqueue([lyricsId])
		await invalidateCacheForLyric(env, lyricsId)
	}
	return result
}

export async function rejectRevision(
	env: Env,
	lyricsId: number,
	revisionId: number,
	reviewerId: number,
	note: string | null,
	source: CouncilSource
): Promise<DecisionResult> {
	const log: DecisionLog = { kind: "edit_reject", source, note }
	return decide(env, lyricsId, revisionId, reviewerId, log, (tx, revision) =>
		recordReview(tx, revision.id, "rejected", reviewerId, note)
	)
}

type PendingRow = Awaited<ReturnType<typeof listPendingRevisionRows>>[number]

export type PendingRevisionSummary = Omit<PendingRevisionCard, "diffPreview" | "diffFull">

function pendingSummary(row: PendingRow): PendingRevisionSummary {
	return {
		lyricsId: row.lyrics_id,
		revisionId: row.id,
		revNo: row.rev_no,
		liveRevNo: row.live_rev_no,
		videoId: row.video_id,
		song: row.song,
		artist: row.artist,
		...aiFlag(row.ai_generated),
		format: row.format,
		pendingReason: row.pending_reason,
		jevProbability: row.jev_probability,
		textDrift: row.text_drift,
		timingDrift: row.timing_drift,
		author: revisionAuthor(row.author_key_id, row.author_nickname),
		authorKeyId: row.author_key_id,
		suggestion: row.suggestion,
		ownerless: row.ownerless,
		authorNote: row.author_note,
		createdAt: row.created_at,
	}
}

export async function listPendingRevisions(env: Env): Promise<PendingRevisionSummary[]> {
	const rows = await listPendingRevisionRows(env.DB, config.revisions.pendingQueueLimit)
	return rows.map(pendingSummary)
}

export async function listPendingCards(env: Env): Promise<PendingRevisionCard[]> {
	const rows = await listPendingRevisionRows(env.DB, config.revisions.pendingQueueLimit)
	return Promise.all(
		rows.map(async (row) => {
			const review = reviewDiff(
				await revisionLines(row.live_lyrics, row.live_format),
				await revisionLines(row.lyrics, row.format),
				[
					{ field: "language", before: row.live_language, after: row.language },
					{ field: "isrc", before: row.live_isrc, after: row.isrc },
					{
						field: "album",
						before: row.lyric_album,
						after: row.album_known ? row.album : row.lyric_album,
					},
				],
				{ before: `rev ${row.live_rev_no}`, after: `rev ${row.rev_no}` }
			)
			return { ...pendingSummary(row), diffPreview: review.preview, diffFull: review.full }
		})
	)
}
