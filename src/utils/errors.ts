// The `error` field is the legacy single-string contract; existing clients
// may exact-match on it, so it stays at its pre-existing value per code.
// The `code` field is the stable machine-readable contract for new clients.
// The `hint` field is humanized display copy and may evolve.
import { config } from "@/config"

export const ErrorCode = {
	INVALID_PAYLOAD: "INVALID_PAYLOAD",
	SONG_TOO_LONG: "SONG_TOO_LONG",
	ARTIST_TOO_LONG: "ARTIST_TOO_LONG",
	PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
	INVALID_DURATION: "INVALID_DURATION",
	TTML_MALFORMED: "TTML_MALFORMED",
	TTML_FORMATTED: "TTML_FORMATTED",
	TTML_ZERO_DURATION_WORDS: "TTML_ZERO_DURATION_WORDS",
	RATE_LIMITED: "RATE_LIMITED",
	VARIANT_CAP_REACHED: "VARIANT_CAP_REACHED",
	NEW_KEY_UPLOAD_LIMIT: "NEW_KEY_UPLOAD_LIMIT",
	AUTH_REQUIRED: "AUTH_REQUIRED",
	INVALID_ID: "INVALID_ID",
	NOT_OWNER: "NOT_OWNER",
	LINK_CAP_REACHED: "LINK_CAP_REACHED",
	DURATION_MISMATCH: "DURATION_MISMATCH",
	VIDEO_UNVERIFIABLE: "VIDEO_UNVERIFIABLE",
	CANNOT_UNLINK_PRIMARY: "CANNOT_UNLINK_PRIMARY",
	NOT_FOUND: "NOT_FOUND",
	MISSING_QUERY: "MISSING_QUERY",
	LOOKUP_PENDING: "LOOKUP_PENDING",
	INVALID_SIGNED_BODY: "INVALID_SIGNED_BODY",
	TIMESTAMP_EXPIRED: "TIMESTAMP_EXPIRED",
	NONCE_REPLAY: "NONCE_REPLAY",
	PUBLIC_KEY_REQUIRED: "PUBLIC_KEY_REQUIRED",
	KEY_ID_MISMATCH: "KEY_ID_MISMATCH",
	INVALID_SIGNATURE: "INVALID_SIGNATURE",
	WRONG_ENDPOINT: "WRONG_ENDPOINT",
	DEVICE_UNKNOWN: "DEVICE_UNKNOWN",
	DEVICE_REVOKED: "DEVICE_REVOKED",
	EXPORT_KEY_NOT_ALLOWED: "EXPORT_KEY_NOT_ALLOWED",
	DEVICE_DISTRUSTED: "DEVICE_DISTRUSTED",
	VOUCHER_INVALID: "VOUCHER_INVALID",
	DEVICE_KEY_TAKEN: "DEVICE_KEY_TAKEN",
	DEVICE_LIMIT: "DEVICE_LIMIT",
	IDENTITY_EXISTS: "IDENTITY_EXISTS",
	P256_MIGRATION_CLOSED: "P256_MIGRATION_CLOSED",
	IDENTITY_BANNED: "IDENTITY_BANNED",
	DEVICE_AUTH_UNAVAILABLE: "DEVICE_AUTH_UNAVAILABLE",
	CLIENT_UPGRADE_REQUIRED: "CLIENT_UPGRADE_REQUIRED",
	CANNOT_REVOKE_SELF: "CANNOT_REVOKE_SELF",
	SESSION_INVALID: "SESSION_INVALID",
	INVALID_VOTE: "INVALID_VOTE",
	INVALID_REPORT_REASON: "INVALID_REPORT_REASON",
	REPORT_DETAILS_TOO_LONG: "REPORT_DETAILS_TOO_LONG",
	INVALID_CURSOR: "INVALID_CURSOR",
	INVALID_FEATURED_BADGES: "INVALID_FEATURED_BADGES",
	UNKNOWN_AVATAR_PRESET: "UNKNOWN_AVATAR_PRESET",
	INVALID_AVATAR_TYPE: "INVALID_AVATAR_TYPE",
	DISCORD_AVATAR_UNAVAILABLE: "DISCORD_AVATAR_UNAVAILABLE",
	SONG_NOT_SUBMITTED: "SONG_NOT_SUBMITTED",
	SONG_ARTWORK_UNAVAILABLE: "SONG_ARTWORK_UNAVAILABLE",
	INVALID_PROFILE_SETTINGS: "INVALID_PROFILE_SETTINGS",
	AVATAR_PRESET_EXISTS: "AVATAR_PRESET_EXISTS",
	AVATAR_IMAGE_INVALID: "AVATAR_IMAGE_INVALID",
	CDN_UNAVAILABLE: "CDN_UNAVAILABLE",
	LINK_BLACKLISTED: "LINK_BLACKLISTED",
	LINKING_DISABLED: "LINKING_DISABLED",
	NOT_LINKED: "NOT_LINKED",
	MIGRATION_ALREADY_ACTIVE: "MIGRATION_ALREADY_ACTIVE",
	MIGRATION_NOT_READY: "MIGRATION_NOT_READY",
	MIGRATION_NOT_OWNER: "MIGRATION_NOT_OWNER",
	MIGRATION_ALREADY_COMMITTED: "MIGRATION_ALREADY_COMMITTED",
	MIGRATION_IN_PROGRESS: "MIGRATION_IN_PROGRESS",
	MIGRATION_EXPIRED: "MIGRATION_EXPIRED",
	MIGRATION_FAILED: "MIGRATION_FAILED",
	MIGRATION_SAME_KEY: "MIGRATION_SAME_KEY",
	MIGRATION_OLD_KEY_NO_USER: "MIGRATION_OLD_KEY_NO_USER",
	MIGRATION_BOTH_KEYS_LINKED: "MIGRATION_BOTH_KEYS_LINKED",
	MIGRATION_NOT_FOUND: "MIGRATION_NOT_FOUND",
	MIGRATION_NOT_COMMITTED: "MIGRATION_NOT_COMMITTED",
	MIGRATION_HAS_INTERIM_ACTIVITY: "MIGRATION_HAS_INTERIM_ACTIVITY",
	MIGRATION_ALREADY_RESTORED: "MIGRATION_ALREADY_RESTORED",
	NOT_COMMITTEE: "NOT_COMMITTEE",
	BOOST_SELF: "BOOST_SELF",
	BOOST_TARGET_COMMITTEE: "BOOST_TARGET_COMMITTEE",
	BOOST_QUOTA_EXCEEDED: "BOOST_QUOTA_EXCEEDED",
	BOOST_ALREADY_ACTIVE: "BOOST_ALREADY_ACTIVE",
	BOOST_NOT_OWNER: "BOOST_NOT_OWNER",
	REJECT_ALREADY_ACTIVE: "REJECT_ALREADY_ACTIVE",
	SEAL_BLOCKED_BY_REJECTION: "SEAL_BLOCKED_BY_REJECTION",
	REJECT_BLOCKED_BY_SEAL: "REJECT_BLOCKED_BY_SEAL",
	NO_CHANGES: "NO_CHANGES",
	PROPOSAL_OPEN: "PROPOSAL_OPEN",
	ALREADY_DECIDED: "ALREADY_DECIDED",
	STALE: "STALE",
	EXAM_TOKEN_INVALID: "EXAM_TOKEN_INVALID",
	EXAM_TOKEN_EXPIRED: "EXAM_TOKEN_EXPIRED",
	EXAM_ALREADY_SUBMITTED: "EXAM_ALREADY_SUBMITTED",
	EXAM_SESSION_NOT_FOUND: "EXAM_SESSION_NOT_FOUND",
	EXAM_ANSWER_LOCKED: "EXAM_ANSWER_LOCKED",
	EXAM_NOT_CONFIGURED: "EXAM_NOT_CONFIGURED",
	BOOKMARK_HELD: "BOOKMARK_HELD",
	BOOKMARK_CAP: "BOOKMARK_CAP",
	NOT_COUNCIL_ADMIN: "NOT_COUNCIL_ADMIN",
	INVALID_OPINION: "INVALID_OPINION",
	PROTECTED_MEMBER: "PROTECTED_MEMBER",
	FLAG_CONFLICT: "FLAG_CONFLICT",
	STRIKE_ALREADY_UNDONE: "STRIKE_ALREADY_UNDONE",
	OWN_SUGGESTION: "OWN_SUGGESTION",
	OWNER_WINDOW_OPEN: "OWNER_WINDOW_OPEN",
	SUGGEST_NEEDS_LYRIC: "SUGGEST_NEEDS_LYRIC",
} as const

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode]

type Template = { error: string; hint: string }

const TEMPLATES: Record<ErrorCode, Template> = {
	INVALID_PAYLOAD: {
		error: "Invalid submission payload",
		hint: "Some required info is missing or doesn't look right. Make sure the song name, artist, video, and lyrics are all filled in.",
	},
	SONG_TOO_LONG: {
		error: "Song name too long",
		hint: "The song name is too long. Try a shorter version.",
	},
	ARTIST_TOO_LONG: {
		error: "Artist name too long",
		hint: "The artist name is too long. Try a shorter version.",
	},
	PAYLOAD_TOO_LARGE: {
		error: "Lyrics content too large",
		hint: "These lyrics are too big to submit. If there's extra formatting or notes mixed in with the text, try cleaning those out first.",
	},
	INVALID_DURATION: {
		error: "Invalid duration",
		hint: "The song length doesn't look right. Double-check that it matches the actual track length.",
	},
	TTML_MALFORMED: {
		error: "Malformed TTML content",
		hint: "The TTML file looks incomplete or broken. Try re-exporting it from your lyrics tool and submitting again.",
	},
	TTML_FORMATTED: {
		error: "Formatted TTML",
		hint: "The TTML file has extra formatting that breaks the word-by-word timing. Try re-exporting it without any auto-formatting or pretty-printing.",
	},
	TTML_ZERO_DURATION_WORDS: {
		error: "Zero-duration word timing",
		hint: "Most words in this file start and end at the same timestamp, so there's no word-by-word timing to play back. This gets submitted as rich-sync but behaves like line-sync. Give each word a real start and end time, or submit it as line-synced lyrics instead.",
	},
	RATE_LIMITED: {
		error: "Rate limited. Try again later.",
		hint: "You're submitting too quickly. Wait a moment and try again.",
	},
	VARIANT_CAP_REACHED: {
		error: "Maximum variants reached",
		hint: "You've already submitted the maximum number of versions for this song. Delete one of your existing submissions to add a new one.",
	},
	NEW_KEY_UPLOAD_LIMIT: {
		error: "New account upload limit reached",
		hint: `New accounts can submit up to ${config.freshKey.dailyUploads} lyrics in their first day. You can submit more once your account is a day old.`,
	},
	AUTH_REQUIRED: {
		error: "Authentication required",
		hint: "You need to be signed in to do this.",
	},
	INVALID_ID: {
		error: "Invalid ID",
		hint: "The link or ID doesn't look right. Double-check it and try again.",
	},
	NOT_OWNER: {
		error: "Not your submission",
		hint: "You can only delete submissions you made yourself.",
	},
	LINK_CAP_REACHED: {
		error: "Link limit reached",
		hint: "This lyric already covers the maximum number of videos. Remove one before adding another.",
	},
	DURATION_MISMATCH: {
		error: "Video length does not match",
		hint: "That video's length is too different from this song, so it can't be linked.",
	},
	VIDEO_UNVERIFIABLE: {
		error: "Could not verify video",
		hint: "We couldn't read that video's details. It may be private, removed, or region-locked.",
	},
	CANNOT_UNLINK_PRIMARY: {
		error: "Cannot remove the home video",
		hint: "This is the lyric's original video and can't be unlinked.",
	},
	NOT_FOUND: {
		error: "Lyrics not found",
		hint: "Couldn't find lyrics for this. Try a different search, or be the first to submit them.",
	},
	MISSING_QUERY: {
		error: "Provide either 'v' (videoId) or 'song' + 'artist'",
		hint: "To search, add either a video link or both the song and artist names.",
	},
	LOOKUP_PENDING: {
		error: "Lookup pending",
		hint: "We're still matching this track. Try again in a few seconds.",
	},
	INVALID_SIGNED_BODY: {
		error: "INVALID_SIGNED_BODY",
		hint: "Something looks off with this request. Try again. If it keeps happening, the extension may need an update.",
	},
	TIMESTAMP_EXPIRED: {
		error: "TIMESTAMP_EXPIRED",
		hint: "This took too long to reach us, or your device's clock might be off. Check the time on your device and try again.",
	},
	NONCE_REPLAY: {
		error: "NONCE_REPLAY",
		hint: "We already received this exact request. If you meant to send a new submission, refresh and try again.",
	},
	PUBLIC_KEY_REQUIRED: {
		error: "PUBLIC_KEY_REQUIRED",
		hint: "This device isn't fully set up yet. Try again in a moment. If it keeps happening, the extension may need an update.",
	},
	KEY_ID_MISMATCH: {
		error: "KEY_ID_MISMATCH",
		hint: "Something's off with how this request was signed. Try again. If it keeps happening, the extension may need an update.",
	},
	INVALID_SIGNATURE: {
		error: "INVALID_SIGNATURE",
		hint: "Couldn't verify this request. Try again. If it keeps happening, the extension may need an update.",
	},
	WRONG_ENDPOINT: {
		error: "WRONG_ENDPOINT",
		hint: "This request was signed for a different service or route. Try again. If it keeps happening, the extension may need an update.",
	},
	DEVICE_UNKNOWN: {
		error: "DEVICE_UNKNOWN",
		hint: "This browser's key isn't bound to your identity yet. The extension binds it automatically; try again in a moment.",
	},
	DEVICE_REVOKED: {
		error: "DEVICE_REVOKED",
		hint: "This browser's key was revoked. Import your identity again or recover it through Discord.",
	},
	EXPORT_KEY_NOT_ALLOWED: {
		error: "EXPORT_KEY_NOT_ALLOWED",
		hint: "An export key can only add a new browser or sign in on the website. It can't sign this request.",
	},
	DEVICE_DISTRUSTED: {
		error: "DEVICE_DISTRUSTED",
		hint: "This browser was bound after P-256 stopped being trusted. Recover your identity through Discord.",
	},
	VOUCHER_INVALID: {
		error: "VOUCHER_INVALID",
		hint: "The key vouching for this browser isn't valid for this identity.",
	},
	DEVICE_KEY_TAKEN: {
		error: "DEVICE_KEY_TAKEN",
		hint: "This browser key already belongs to another identity. The extension will make a new one.",
	},
	DEVICE_LIMIT: {
		error: "DEVICE_LIMIT",
		hint: "This identity has too many active keys. Revoke one in Devices, or wait: a browser stops counting after about three months unused.",
	},
	IDENTITY_EXISTS: {
		error: "IDENTITY_EXISTS",
		hint: "That identity already exists.",
	},
	P256_MIGRATION_CLOSED: {
		error: "P256_MIGRATION_CLOSED",
		hint: "Old identity keys can no longer be upgraded automatically. Recover your identity through Discord.",
	},
	IDENTITY_BANNED: {
		error: "IDENTITY_BANNED",
		hint: "This identity is banned.",
	},
	DEVICE_AUTH_UNAVAILABLE: {
		error: "DEVICE_AUTH_UNAVAILABLE",
		hint: "Identity upgrades are unavailable right now. Try again later.",
	},
	CLIENT_UPGRADE_REQUIRED: {
		error: "CLIENT_UPGRADE_REQUIRED",
		hint: "This version of the extension is too old. Update Better Lyrics.",
	},
	CANNOT_REVOKE_SELF: {
		error: "CANNOT_REVOKE_SELF",
		hint: "A browser can't revoke its own key. Revoke it from another browser.",
},
	SESSION_INVALID: {
		error: "SESSION_INVALID",
		hint: "Your session has expired. Sign in again.",
	},
	INVALID_VOTE: {
		error: "Vote must be 1 or -1",
		hint: "Couldn't register your vote. Try again. If it keeps happening, the extension may need an update.",
	},
	INVALID_REPORT_REASON: {
		error: "Invalid report reason",
		hint: "Couldn't submit this report. Pick one of the available reasons and try again.",
	},
	REPORT_DETAILS_TOO_LONG: {
		error: "Report details too long",
		hint: "The extra details on this report are too long. Try a shorter explanation (under 1000 characters).",
	},
	INVALID_CURSOR: {
		error: "Invalid cursor",
		hint: "The page cursor looks malformed. Reload the list and try again.",
	},
	INVALID_FEATURED_BADGES: {
		error: "Invalid featured badges",
		hint: "That selection isn't valid. Pick badges you've earned, up to the featured limit.",
	},
	UNKNOWN_AVATAR_PRESET: {
		error: "Unknown avatar",
		hint: "That picture isn't in the avatar catalogue. Pick one from GET /avatars.",
	},
	INVALID_AVATAR_TYPE: {
		error: "Invalid avatar type",
		hint: "Choose a preset, your Discord photo, a song you submitted, or the generated default.",
	},
	DISCORD_AVATAR_UNAVAILABLE: {
		error: "Discord photo unavailable",
		hint: "Link Discord and approve it once more so Unison can use your Discord photo.",
	},
	SONG_NOT_SUBMITTED: {
		error: "Song not submitted by you",
		hint: "You can only use the cover of a song you submitted lyrics for.",
	},
	SONG_ARTWORK_UNAVAILABLE: {
		error: "Song cover unavailable",
		hint: "This song has no cover art yet. Pick another song or picture.",
	},
	INVALID_PROFILE_SETTINGS: {
		error: "Invalid profile settings",
		hint: "Send banner as a YouTube video id or null, and showDiscord as true or false.",
	},
	AVATAR_PRESET_EXISTS: {
		error: "Avatar already exists",
		hint: "A preset with this name is already in the catalogue. Pick a different name.",
	},
	AVATAR_IMAGE_INVALID: {
		error: "Invalid avatar image",
		hint: "That image could not be processed. Use a JPEG, PNG, GIF, or WebP within the size limit.",
	},
	CDN_UNAVAILABLE: {
		error: "Avatar storage unavailable",
		hint: "Avatar publishing is not configured on the server right now. Try again later.",
	},
	LINK_BLACKLISTED: {
		error: "Account cannot be linked",
		hint: "This is a shared community account, so it can't be linked to a personal Discord.",
	},
	LINKING_DISABLED: {
		error: "Linking unavailable",
		hint: "Account linking is temporarily unavailable. Please try again later.",
	},
	NOT_LINKED: {
		error: "No linked account",
		hint: "This Discord isn't linked to a Better Lyrics key yet. Link it first, then start a migration.",
	},
	MIGRATION_ALREADY_ACTIVE: {
		error: "Migration already in progress",
		hint: "You already have a migration underway. Finish it, or wait for it to expire, before starting another.",
	},
	MIGRATION_NOT_READY: {
		error: "Migration not ready",
		hint: "Prove control of the new key first by opening the sign-in link in the new extension.",
	},
	MIGRATION_NOT_OWNER: {
		error: "Not your account",
		hint: "This Discord no longer owns the account being migrated, so it can't be completed.",
	},
	MIGRATION_ALREADY_COMMITTED: {
		error: "Already migrated",
		hint: "This migration was already completed. There's nothing left to do.",
	},
	MIGRATION_IN_PROGRESS: {
		error: "Migration in progress",
		hint: "This migration is already being finalized. Give it a moment, then check the status.",
	},
	MIGRATION_EXPIRED: {
		error: "Migration expired",
		hint: "This migration session timed out. Start a new one to try again.",
	},
	MIGRATION_FAILED: {
		error: "Migration failed",
		hint: "Something went wrong applying the migration. Nothing was changed. Try again in a moment.",
	},
	MIGRATION_SAME_KEY: {
		error: "Same key",
		hint: "The old and new keys are the same, so there is nothing to migrate.",
	},
	MIGRATION_OLD_KEY_NO_USER: {
		error: "Old key has no account",
		hint: "The old key doesn't match any account, so there's nothing to migrate.",
	},
	MIGRATION_BOTH_KEYS_LINKED: {
		error: "Both keys are linked",
		hint: "Both keys already have a Discord link. Unlink one before migrating, otherwise the merge is ambiguous.",
	},
	MIGRATION_NOT_FOUND: {
		error: "Migration not found",
		hint: "No migration exists for that id.",
	},
	MIGRATION_NOT_COMMITTED: {
		error: "Migration not committed",
		hint: "This migration was never committed, so there's nothing to undo.",
	},
	MIGRATION_HAS_INTERIM_ACTIVITY: {
		error: "Account changed since migration",
		hint: "New activity landed on the account after the migration, so it can't be safely rolled back.",
	},
	MIGRATION_ALREADY_RESTORED: {
		error: "Already restored",
		hint: "This migration was already undone, so there is nothing to roll back.",
	},
	NOT_COMMITTEE: {
		error: "Not a council member",
		hint: "This action is limited to Better Lyrics Council members.",
	},
	BOOST_SELF: {
		error: "Cannot boost your own submission",
		hint: "You can't boost lyrics you submitted yourself.",
	},
	BOOST_TARGET_COMMITTEE: {
		error: "Cannot boost a council submission",
		hint: "This lyric was submitted by a council member, so it can't be boosted.",
	},
	BOOST_QUOTA_EXCEEDED: {
		error: "Boost quota reached",
		hint: "You've used all your boosts for this month. They reset at the start of next month.",
	},
	BOOST_ALREADY_ACTIVE: {
		error: "Already boosted",
		hint: "This lyric already has an active council boost.",
	},
	BOOST_NOT_OWNER: {
		error: "Not your boost",
		hint: "You can only revoke a boost you applied yourself.",
	},
	REJECT_ALREADY_ACTIVE: {
		error: "Already rejected",
		hint: "This lyric already has an active council rejection.",
	},
	SEAL_BLOCKED_BY_REJECTION: {
		error: "Lyric is rejected",
		hint: "The council rejected this lyric. Undo the rejection before sealing it.",
	},
	REJECT_BLOCKED_BY_SEAL: {
		error: "Lyric is sealed",
		hint: "The council sealed this lyric. Ask the member who sealed it to lift the seal before rejecting it.",
	},
	PROPOSAL_OPEN: {
		error: "Proposal already open",
		hint: "This song already has an open details proposal. Vote on it in the council dashboard.",
	},
	NO_CHANGES: {
		error: "No changes",
		hint: "This matches the live version. Change the lyrics, language, or ISRC before saving.",
	},
	ALREADY_DECIDED: {
		error: "Already decided",
		hint: "This revision was already approved or rejected.",
	},
	STALE: {
		error: "Revision out of date",
		hint: "This revision was replaced or withdrawn. Refresh and check again.",
	},
	EXAM_TOKEN_INVALID: {
		error: "Invalid exam link",
		hint: "This exam link isn't valid. Ask in Discord for a fresh one.",
	},
	EXAM_TOKEN_EXPIRED: {
		error: "Exam link expired",
		hint: "This exam link has expired. Ask in Discord for a fresh one.",
	},
	EXAM_ALREADY_SUBMITTED: {
		error: "Exam already submitted",
		hint: "You've already submitted this exam. Council admins review from here and you'll hear back in Discord.",
	},
	EXAM_SESSION_NOT_FOUND: {
		error: "Exam session not found",
		hint: "Couldn't find that exam session.",
	},
	EXAM_ANSWER_LOCKED: {
		error: "Answer locked",
		hint: "This choice is final and can't be changed.",
	},
	EXAM_NOT_CONFIGURED: {
		error: "Exam not configured",
		hint: "The exam link base URL is not set on the server.",
	},
	BOOKMARK_HELD: {
		error: "Another council member holds this item",
		hint: "Someone bookmarked this item and is likely reviewing it. It returns to the open queue when they decide, release it, or the bookmark expires.",
	},
	BOOKMARK_CAP: {
		error: "Bookmark limit reached",
		hint: "You already hold the maximum number of bookmarks. Release one or decide on it first.",
	},
	NOT_COUNCIL_ADMIN: {
		error: "Council admins only",
		hint: "This action is limited to council admins.",
	},
	PROTECTED_MEMBER: {
		error: "This member cannot be removed here",
		hint: "Council admins, including you, are removed by a server admin.",
	},
	FLAG_CONFLICT: {
		error: "You cannot vote on this flag",
		hint: "You submitted or reported this lyric, so another council member has to decide it.",
	},
	STRIKE_ALREADY_UNDONE: {
		error: "Strike already undone",
		hint: "Another council admin already restored these votes.",
	},
	OWN_SUGGESTION: {
		error: "Cannot decide your own suggestion",
		hint: "The lyric's owner or the council decides it. You can withdraw it instead.",
	},
	OWNER_WINDOW_OPEN: {
		error: "Waiting on the owner",
		hint: `The owner has ${config.revisions.ownerDecisionSec / 86400} days to decide this suggestion. Check back after that.`,
	},
	SUGGEST_NEEDS_LYRIC: {
		error: "Add a lyric first",
		hint: "Add a lyric of your own first. Then you can suggest edits to other lyrics.",
	},
	INVALID_OPINION: {
		error: "Invalid opinion",
		hint: "Choose support or object, or send null to clear your opinion. Notes are limited to 1000 characters.",
	},
}

export type SubmissionErrorBody = {
	success: false
	error: string
	code: ErrorCode
	hint: string
}

export function buildError(
	code: ErrorCode,
	overrides?: { error?: string; hint?: string }
): SubmissionErrorBody {
	const template = TEMPLATES[code]
	return {
		success: false,
		error: overrides?.error ?? template.error,
		code,
		hint: overrides?.hint ?? template.hint,
	}
}
