import type { BadgeRef, LyricsSearchResult, Mark, MarkActor } from "@/types"
import { generatePetName } from "@/utils/petname"
import { describe, expect, it } from "vitest"
import { type LyricsRowForResponse, toResponse, toSearchResponse } from "./lyrics.transformers"

const sealMark: Mark = {
	type: "seal",
	label: "Better Lyrics Council Approved (BLCA)",
	icon: "/badges/committee/image.svg",
	by: {
		keyId: "feedbeef".repeat(8),
		displayName: "Council Cat",
		tier: "legendary",
		level: 1,
		levelProgress: 0,
		badgeCount: 0,
		topBadge: null,
		featured: [],
		avatarUrl: null,
	},
	at: 1700000000,
}

const topBadge: BadgeRef = { key: "verified-contributor", name: "Verified Contributor", tier: 3 }
const submitterActor: MarkActor = {
	keyId: "0".repeat(64),
	displayName: "Actor Ann",
	tier: "elite",
	level: 6,
	levelProgress: 0.5,
	badgeCount: 4,
	topBadge,
	featured: [topBadge],
	avatarUrl: "https://cdn.betterlyrics.org/avatars/alien-cat.webp",
}

const baseRow: LyricsRowForResponse = {
	id: 42,
	video_id: "abc123",
	song: "Test Song",
	artist: "Test Artist",
	album: "Test Album",
	isrc: "USRC17607839",
	lyrics: "[00:00.00] Test",
	format: "lrc",
	language: "en",
	sync_type: "linesync",
	score: 5,
	effective_score: 0.75,
	vote_count: 10,
	confidence: "medium",
}

describe("toResponse", () => {
	it("maps base lyrics fields with renaming to camelCase", () => {
		const result = toResponse(baseRow)

		expect(result).toMatchObject({
			id: 42,
			videoId: "abc123",
			song: "Test Song",
			artist: "Test Artist",
			album: "Test Album",
			isrc: "USRC17607839",
			lyrics: "[00:00.00] Test",
			format: "lrc",
			language: "en",
			syncType: "linesync",
			score: 5,
			effectiveScore: 0.75,
			voteCount: 10,
			confidence: "medium",
		})
	})

	it("carries the creation time in unix seconds when the row has it", () => {
		expect(toResponse({ ...baseRow, created_at: 1700000000 }).createdAt).toBe(1700000000)
	})

	it("flags an AI song and leaves the key out for any other", () => {
		expect(toResponse({ ...baseRow, ai_generated: true }).aiGenerated).toBe(true)
		expect(toResponse({ ...baseRow, ai_generated: false })).not.toHaveProperty("aiGenerated")
		expect(toResponse(baseRow)).not.toHaveProperty("aiGenerated")
	})

	it("includes submitter when both keyId and reputation are present", () => {
		const keyId = "deadbeef".repeat(8)
		const result = toResponse({
			...baseRow,
			submitter_key_id: keyId,
			submitter_reputation: 1.42,
			submitter_nickname: "Curator Cat",
		})

		expect(result.submitter).toEqual({
			keyId,
			reputation: 1.42,
			displayName: "Curator Cat",
			tier: null,
			level: 1,
			levelProgress: 0,
			badgeCount: 0,
			topBadge: null,
			featured: [],
			avatarUrl: null,
		})
	})

	it("carries the passed submitter actor's gamification fields", () => {
		const keyId = "deadbeef".repeat(8)
		const result = toResponse(
			{
				...baseRow,
				submitter_id: 7,
				submitter_key_id: keyId,
				submitter_reputation: 1.42,
				submitter_nickname: "Curator Cat",
			},
			undefined,
			undefined,
			new Map([[7, submitterActor]])
		)

		expect(result.submitter).toEqual({
			keyId,
			reputation: 1.42,
			displayName: "Curator Cat",
			tier: "elite",
			level: 6,
			levelProgress: 0.5,
			badgeCount: 4,
			topBadge,
			featured: [topBadge],
			avatarUrl: "https://cdn.betterlyrics.org/avatars/alien-cat.webp",
		})
	})

	it("falls back to generatePetName when submitter_nickname is null", () => {
		const keyId = "abcdef12".repeat(8)
		const result = toResponse({
			...baseRow,
			submitter_key_id: keyId,
			submitter_reputation: 1.0,
			submitter_nickname: null,
		})

		expect(result.submitter).toEqual({
			keyId,
			reputation: 1.0,
			displayName: generatePetName(keyId),
			tier: null,
			level: 1,
			levelProgress: 0,
			badgeCount: 0,
			topBadge: null,
			featured: [],
			avatarUrl: null,
		})
	})

	it("omits submitter when both fields are absent", () => {
		const result = toResponse(baseRow)
		expect(result.submitter).toBeUndefined()
	})

	it("omits submitter when key_id is null (anonymous lyrics row)", () => {
		const result = toResponse({
			...baseRow,
			submitter_key_id: null,
			submitter_reputation: 1.0,
		})
		expect(result.submitter).toBeUndefined()
	})

	it("omits submitter when reputation is null (legacy row before reputation column)", () => {
		const result = toResponse({
			...baseRow,
			submitter_key_id: "deadbeef".repeat(8),
			submitter_reputation: null,
		})
		expect(result.submitter).toBeUndefined()
	})

	it("preserves reputation of 0 (does not treat as missing)", () => {
		const keyId = "abcdef".repeat(8)
		const result = toResponse({
			...baseRow,
			submitter_key_id: keyId,
			submitter_reputation: 0,
		})

		expect(result.submitter).toEqual({
			keyId,
			reputation: 0,
			displayName: generatePetName(keyId),
			tier: null,
			level: 1,
			levelProgress: 0,
			badgeCount: 0,
			topBadge: null,
			featured: [],
			avatarUrl: null,
		})
	})

	it("converts null album to undefined for clean JSON", () => {
		const result = toResponse({ ...baseRow, album: null })
		expect(result.album).toBeUndefined()
	})

	it("converts null isrc to undefined", () => {
		const result = toResponse({ ...baseRow, isrc: null })
		expect(result.isrc).toBeUndefined()
	})

	it("converts null language to undefined", () => {
		const result = toResponse({ ...baseRow, language: null })
		expect(result.language).toBeUndefined()
	})

	it("converts empty string album to undefined (treats as missing)", () => {
		const result = toResponse({ ...baseRow, album: "" })
		expect(result.album).toBeUndefined()
	})

	it("maps hidden, defaulting to false when the row omits it", () => {
		expect(toResponse(baseRow).hidden).toBe(false)
		expect(toResponse({ ...baseRow, hidden: true }).hidden).toBe(true)
	})
})

describe("toResponse fulfillment badge", () => {
	it("omits fulfilled when no badge provided", () => {
		const res = toResponse(baseRow)
		expect(res.fulfilled).toBeUndefined()
	})

	it("includes fulfilled when badge provided", () => {
		const res = toResponse(baseRow, {
			demand: 3.5,
			requestCount: 2,
			fulfilledAt: 1700000000,
		})
		expect(res.fulfilled).toEqual({
			demand: 3.5,
			requestCount: 2,
			fulfilledAt: 1700000000,
		})
	})

	it("passes null through as undefined", () => {
		const res = toResponse(baseRow, null)
		expect(res.fulfilled).toBeUndefined()
	})
})

describe("toSearchResponse", () => {
	const baseSearchRow: LyricsSearchResult = {
		id: 7,
		video_id: "vid",
		song: "Song",
		artist: "Artist",
		album: null,
		isrc: null,
		duration: 240,
		format: "ttml",
		language: null,
		sync_type: "richsync",
		score: 3,
		effective_score: 0.5,
		vote_count: 4,
		confidence: "low",
		created_at: 1700000000,
		submitter_id: null,
		match_score: 0.85,
		tier: 2,
	}

	it("maps search fields and exposes matchScore", () => {
		const result = toSearchResponse(baseSearchRow)

		expect(result).toEqual({
			id: 7,
			videoId: "vid",
			song: "Song",
			artist: "Artist",
			album: undefined,
			isrc: undefined,
			duration: 240,
			format: "ttml",
			language: undefined,
			syncType: "richsync",
			score: 3,
			effectiveScore: 0.5,
			voteCount: 4,
			confidence: "low",
			matchScore: 0.85,
		})
	})

	it("does not include tier in public response", () => {
		const result = toSearchResponse(baseSearchRow) as Record<string, unknown>
		expect(result.tier).toBeUndefined()
	})

	it("does not leak created_at as snake_case", () => {
		const result = toSearchResponse(baseSearchRow) as Record<string, unknown>
		expect(result.created_at).toBeUndefined()
	})

	it("exposes submitter when key id and reputation are present", () => {
		const keyId = "deadbeef".repeat(8)
		const result = toSearchResponse({
			...baseSearchRow,
			submitter_id: 99,
			submitter_key_id: keyId,
			submitter_reputation: 1.42,
			submitter_nickname: "Curator Cat",
		})
		expect(result.submitter).toEqual({
			keyId,
			reputation: 1.42,
			displayName: "Curator Cat",
			tier: null,
			level: 1,
			levelProgress: 0,
			badgeCount: 0,
			topBadge: null,
			featured: [],
			avatarUrl: null,
		})
	})

	it("carries the passed submitter actor's gamification fields", () => {
		const keyId = "deadbeef".repeat(8)
		const result = toSearchResponse(
			{
				...baseSearchRow,
				submitter_id: 99,
				submitter_key_id: keyId,
				submitter_reputation: 1.42,
				submitter_nickname: "Curator Cat",
			},
			undefined,
			submitterActor
		)
		expect(result.submitter).toEqual({
			keyId,
			reputation: 1.42,
			displayName: "Curator Cat",
			tier: "elite",
			level: 6,
			levelProgress: 0.5,
			badgeCount: 4,
			topBadge,
			featured: [topBadge],
			avatarUrl: "https://cdn.betterlyrics.org/avatars/alien-cat.webp",
		})
	})

	it("falls back to a pet name when nickname is null", () => {
		const keyId = "abcdef12".repeat(8)
		const result = toSearchResponse({
			...baseSearchRow,
			submitter_id: 5,
			submitter_key_id: keyId,
			submitter_reputation: 1,
			submitter_nickname: null,
		})
		expect(result.submitter).toEqual({
			keyId,
			reputation: 1,
			displayName: generatePetName(keyId),
			tier: null,
			level: 1,
			levelProgress: 0,
			badgeCount: 0,
			topBadge: null,
			featured: [],
			avatarUrl: null,
		})
	})

	it("omits submitter for anonymous rows", () => {
		expect(toSearchResponse(baseSearchRow).submitter).toBeUndefined()
	})
})

describe("marks additivity", () => {
	const preChangeResponse = {
		id: 42,
		videoId: "abc123",
		song: "Test Song",
		artist: "Test Artist",
		album: "Test Album",
		isrc: "USRC17607839",
		lyrics: "[00:00.00] Test",
		format: "lrc",
		language: "en",
		syncType: "linesync",
		score: 5,
		effectiveScore: 0.75,
		voteCount: 10,
		confidence: "medium",
		hidden: false,
		submitter: undefined,
		fulfilled: undefined,
	}

	it("toResponse without marks is byte-identical to the pre-change response", () => {
		const result = toResponse(baseRow)
		expect(result).toEqual(preChangeResponse)
		expect(result.marks).toBeUndefined()
		expect(JSON.stringify(result)).toBe(JSON.stringify(preChangeResponse))
	})

	it("toResponse with marks keeps every existing field byte-identical and appends marks", () => {
		const without = toResponse(baseRow)
		const withMarks = toResponse(baseRow, undefined, [sealMark])
		const { marks, ...rest } = withMarks
		expect(rest).toEqual(without)
		expect(marks).toEqual([sealMark])
	})

	it("toResponse drops an empty marks array (no key on the wire)", () => {
		const result = toResponse(baseRow, undefined, [])
		expect(result.marks).toBeUndefined()
		expect(JSON.stringify(result)).toBe(JSON.stringify(preChangeResponse))
	})

	const preChangeSearch = {
		id: 7,
		videoId: "vid",
		song: "Song",
		artist: "Artist",
		album: undefined,
		isrc: undefined,
		duration: 240,
		format: "ttml",
		language: undefined,
		syncType: "richsync",
		score: 3,
		effectiveScore: 0.5,
		voteCount: 4,
		confidence: "low",
		matchScore: 0.85,
		submitter: undefined,
	}

	const baseSearchRow: LyricsSearchResult = {
		id: 7,
		video_id: "vid",
		song: "Song",
		artist: "Artist",
		album: null,
		isrc: null,
		duration: 240,
		format: "ttml",
		language: null,
		sync_type: "richsync",
		score: 3,
		effective_score: 0.5,
		vote_count: 4,
		confidence: "low",
		created_at: 1700000000,
		submitter_id: null,
		match_score: 0.85,
		tier: 2,
	}

	it("toSearchResponse without marks is byte-identical to the pre-change response", () => {
		const result = toSearchResponse(baseSearchRow)
		expect(result).toEqual(preChangeSearch)
		expect(result.marks).toBeUndefined()
		expect(JSON.stringify(result)).toBe(JSON.stringify(preChangeSearch))
	})

	it("toSearchResponse with marks keeps every existing field byte-identical and appends marks", () => {
		const without = toSearchResponse(baseSearchRow)
		const withMarks = toSearchResponse(baseSearchRow, [sealMark])
		const { marks, ...rest } = withMarks
		expect(rest).toEqual(without)
		expect(marks).toEqual([sealMark])
	})
})
