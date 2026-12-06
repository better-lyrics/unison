import { applyOverrides } from "./utils/config-overrides"

export const COMMUNITY_KEY_ID = "cea10b57de8e060ed1a180a00c2bc717a2ab4f231d88fd33ffa6a50a04f23b6e"

const defaults = {
	og: {
		cacheControl: "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800",
		downloadCacheControl: "public, max-age=300",
		siteOrigin: "https://unison.betterlyrics.org",
		memoryEntries: 100,
		editorCredit: { faces: 3, maxNamesChars: 38 },
	},
	artwork: {
		size: 544,
		washSize: 256,
		fetchTimeoutMs: 3000,
		imageCacheControl: "public, max-age=86400, s-maxage=2592000, stale-while-revalidate=604800",
		positiveTtlSeconds: 60 * 60 * 24 * 30,
		negativeTtlSeconds: 60 * 60 * 24 * 7,
		incompleteTtlSeconds: 60 * 10,
		unknownTtlSeconds: 60,
		youTubeMusicTtlSeconds: 60 * 60 * 6,
		resolveBudgetMs: 8000,
		refreshProbability: 0.03,
		cdnBase: "https://cdn.betterlyrics.org/artwork/",
		cdnKeyPrefix: "artwork/",
		cdnCacheControl: "public, max-age=31536000, immutable",
		maxImageBytes: 5 * 1024 * 1024,
		crop: {
			minSide: 256,
			trimThreshold: 40,
			inset: 0.02,
			darkEdge: 22,
			flatStdev: 8,
		},
		deezer: {
			baseUrl: "https://api.deezer.com",
			timeoutMs: 3000,
		},
		itunes: {
			baseUrl: "https://itunes.apple.com",
			timeoutMs: 3000,
			country: "US",
		},
		fallback: {
			gapMs: 1000,
			maxQueue: 1000,
			backfillBatch: 200,
			capBytes: 5 * 1024 ** 3,
			evictBatch: 500,
			evictSchedule: "30 4 * * *",
		},
		breaker: {
			threshold: 3,
			baseOpenMs: 60_000,
			maxOpenMs: 60 * 60_000,
			multiplier: 4,
		},
	},
	submission: {
		maxVariantsPerUserPerVideo: 3,
	},

	freshKey: {
		holdSec: 24 * 3600,
		dailyUploads: 5,
		releaseLookbackSec: 6 * 3600,
		releaseIntervalSec: 300,
	},

	typesafe: {
		endpoint: "https://api.typesafe.ai/v1/systemone",
		model: "jev-latest",
	},

	revisions: {
		textDriftLimit: 0.15,
		timingDriftLimit: 0.3,
		timingLineThresholdMs: 1000,
		minTimingChangeMs: 100,
		perLyricPerWindow: 5,
		perUserPerWindow: 20,
		patchesPerLyricPerWindow: 5,
		proposerMinLiveLyrics: 1,
		windowSeconds: 24 * 60 * 60,
		ownerDecisionSec: 7 * 24 * 60 * 60,
		suggestionInboxLimit: 50,
		editorCreditLimit: 10,
		maxNoteLength: 300,
		maxDiffEdits: 2000,
		diffContextLines: 2,
		diffPreviewLines: 6,
		pendingQueueLimit: 50,
		preview: { maxRequests: 60, windowSeconds: 60 },
		jevFlagThreshold: 0.8,
		jevTimeoutMs: 3000,
		jevLyricContextChars: 12_000, // ~3k tokens of lyrics for Jev; longer songs are trimmed around the edit
		staleSaveRetries: 2,
		languages: new Set<string>([
			"en",
			"es",
			"fr",
			"de",
			"it",
			"pt",
			"nl",
			"sv",
			"da",
			"no",
			"fi",
			"pl",
			"cs",
			"sk",
			"hu",
			"ro",
			"el",
			"tr",
			"ru",
			"uk",
			"ja",
			"ko",
			"zh",
			"zh-Hant",
			"hi",
			"bn",
			"pa",
			"ta",
			"te",
			"ur",
			"id",
			"ms",
			"vi",
			"th",
			"fil",
			"ar",
			"he",
			"fa",
			"sw",
		]),
	},

	videoLinking: {
		maxVideosPerVariant: 20,
		durationDeltaSeconds: 2,
		suggestionCacheTtlSeconds: 60 * 60 * 6,
		emptySuggestionCacheTtlSeconds: 60 * 30,
		videoDetailsCacheTtlSeconds: 60 * 60 * 24 * 30,
		recordingMatch: {
			timeoutMs: 1500,
			maxCandidates: 10,
			concurrency: 5,
			cacheTtlSeconds: 60 * 60 * 24 * 30,
			cacheVersion: "v2", // bump when the question text or state shape changes
			budget: { maxRequests: 300, windowSeconds: 60 },
			dailyBudget: { maxRequests: 20_000, windowSeconds: 60 * 60 * 24 },
			breakerSeconds: 30,
		},
	},

	notifications: {
		windowSec: 30 * 86400,
		listMax: 50,
		reminderLeadSec: 86400,
		discordMaxAgeSec: 86400,
		discordBatchMax: 50,
	},

	moderation: {
		reportsThreshold: 2,
		banChunkSize: 500,
		autoHide: {
			minVotes: 3,
			downvoteRatio: 0.8,
			maxEffectiveScore: -0.5,
			minStandingDownvotes: 2,
			penaltyAfterSec: 24 * 3600,
			rehideGraceSec: 24 * 3600,
			reputationPenalty: 0.2,
		},
		reportHide: {
			threshold: 3,
			reasons: ["spam", "wrong_song", "offensive"] as const,
			perDay: 5,
		},
	},

	requests: {
		windowDays: 30,
		discordNeutralWeight: 1.0,
		needsFixingReportThreshold: 5,
		leaderboard: {
			cacheTtl: 300,
			topN: 200,
			rankScanLimit: 5000,
		},
	},

	board: {
		creditFrom: 1796256000,
		unprovenCap: 1,
		soleProofAlert: 20,
		soleProofWindowSec: 30 * 86400,
	},

	linking: {
		stateTtlSeconds: 600, // OAuth round-trip window for the Discord link flow
		discordScope: "identify",
		blacklistedKeyIds: new Set<string>([COMMUNITY_KEY_ID]),
		botProfileBatchMax: 100,
	},

	avatar: {
		cdnBase: "https://cdn.betterlyrics.org/avatars/",
		cdnKeyPrefix: "avatars/",
		artworkSize: 256,
		maxInputBytes: 8 * 1024 * 1024,
		maxOutputBytes: 512 * 1024,
		maxInputPixels: 50_000_000,
		maxPages: 300,
		catalogueRefreshMs: 5 * 60 * 1000,
		catalogueCacheSeconds: 60,
		reservationTtlMs: 10 * 60 * 1000,
		webp: {
			effort: 6,
			animated: { steps: [65, 50, 40] },
			static: { steps: [80, 70, 60] },
		},
		write: { maxRequests: 20, windowSeconds: 3600 },
	},

	profile: {
		write: { maxRequests: 20, windowSeconds: 3600 },
	},

	// docs/identity-v2.md
	identity: {
		// What v2 payloads name as `aud`. Bodies signed for another service are refused.
		audience: "unison",
		accessSeconds: 15 * 60,
		refreshSeconds: 30 * 24 * 60 * 60,
		deviceInactivityMs: 90 * 24 * 60 * 60 * 1000,
		maxActive: { device: 5, export: 3 },
		labelMaxLength: 64,
		// Stage C turns v1 writes off; P-256 is then only accepted to bind a device key.
		v1Writes: true,
		// Stage E closes P-256 migration once P-256 is judged unsafe.
		p256Migration: true,
		// Earliest credible date of a practical P-256 attack, in ms. Bindings via P-256 made on or
		// after it stop working everywhere. Unset until then.
		p256DistrustAt: Number(process.env.P256_DISTRUST_AT) || null,
		bind: { maxRequests: 10, windowSeconds: 3600 },
		// Checked before any signature work, so junk binds can't burn CPU.
		bindPerIp: { maxRequests: 30, windowSeconds: 3600 },
	},

	migration: {
		sessionTtlSeconds: 900, // time to open the new extension and finish the OAuth prove
		commitLockSeconds: 60,
	},

	reputation: {
		default: 1.0,
		min: 0.0,
		max: 2.0,
		consensusDelta: 0.1,
		selfVoteWeight: 0,
		minVotesForConfidence: 3,
		minScoreForConfidence: 0.5,
		voteWeightFloor: 0.5,
	},

	standing: {
		earlyVoters: 5,
		minNet: 2,
		minConfirmers: 1,
		maxRefreshPasses: 10,
		scoredVotesFrom: 1796256000,
		sealCutoff: true,
		maxNew: 25,
		newWindowSec: 24 * 3600,
		probationFrom: 1796194800,
		probationSec: 7 * 86400,
		alertNewPerRun: 10,
		alertQuietSec: 24 * 3600,
	},

	voteBudget: {
		down: 5,
		windowSec: 24 * 3600,
		maturedLookbackSec: 2 * 3600,
	},

	recalc: {
		maxPasses: 50,
		voteWaitMs: 1500,
		votePollMs: 25,
	},

	voteIntegrity: {
		launchedAt: 1793491200,
		freshSec: 600,
		devotedShare: 0.8,
		lookbackSec: 7 * 86400,
		ring: { minKeys: 5, windowSec: 3 * 3600, baselineSec: 90 * 86400, trafficFactor: 5 },
		serialMinVotes: 5,
		serialWindowSec: 300,
		loyalMinVotes: 5,
		mergeWindowSec: 24 * 3600,
		rival: { launchedAt: 1794096000, minVotes: 2, share: 0.5 },
		repeatPenalty: { reputation: 0.2, xp: -30 },
		multiplier: { windowSec: 30 * 86400, one: 0.8, many: 0.6 },
		cohort: {
			schedule: "*/5 * * * *",
			dryRun: true,
			windowSec: 3600,
			minKeys: 10,
			banMinKeys: 20,
			banClusterSec: 600,
			banTargetShare: 0.5,
			coTargetShare: 0.3,
			freshSubmitterSec: 7 * 86400,
			minTargetVotes: 10,
			minDirectionShare: 0.6,
			creationClusterSec: 3600,
			machineGapSec: 60,
			freshKeySec: 86400,
			readTimeoutMs: 20_000,
			evidenceCurators: 20,
			evidenceLyrics: 50,
			volumeAlert: { freshVotesPerHour: 300, quietSec: 3600 },
			alertHistorySec: 86400,
		},
		uploadCohort: {
			dryRun: true,
			clusterSec: 600,
			minKeys: 5,
			banClusterSec: 120,
			banMinKeys: 8,
			banMinSharedSongs: 3,
			banMinSharedSongsWithIp: 2,
			banSongShare: 0.5,
			minSharedKeys: 3,
			unlinkedHoldMinKeys: 20,
		},
		clique: {
			schedule: "50 5 * * *",
			windowSec: 30 * 86400,
			fanOutCap: 50,
			minShared: 5,
			minJaccard: 0.5,
			minKeys: 3,
			minDensity: 0.5,
			maxCasesPerRun: 20,
			dryRunQuietSec: 7 * 86400,
			readTimeoutMs: 60_000,
		},
	},

	ranking: {
		recencyWeight: 0.5, // bonus for new entries, decays as 1/(1 + age_days)
		confidenceBase: 2, // +N in ln(vote_count + N), keeps ln always positive
		syncTypeBoost: {
			richsync: 1.3,
			linesync: 1.0,
			plain: 0.7,
		},
		primarySlot: {
			minStandingUpvotes: 1,
		},
	},

	supporters: {
		levels: { "347721": "Piano", "347723": "Forte", "347725": "Fortissimo" } as Record<
			string,
			string
		>,
		badgeLevels: ["Forte", "Fortissimo"] as string[],
		url: "https://www.buymeacoffee.com/boidu",
		apiBase: "https://developers.buymeacoffee.com/api/v1",
		syncSchedule: "23 4 * * *",
		syncMaxPages: 50,
		requestTimeoutMs: 10_000,
		creditsCacheSeconds: 300,
		creditsMaxAgeSeconds: 300,
	},
	gamification: {
		xp: {
			weights: {
				reachedMedium: 20,
				reachedHigh: 20,
				consensusVote: 2,
				requestFilled: 15,
				firstForSong: 10,
				penalized: -30,
			},
			levelThresholds: [0, 50, 150, 350, 700, 1200, 1900, 2800, 4000],
		},
		tiers: {
			podium: ["legendary", "grandmaster", "master"] as const,
			elite: { topPercent: 5 },
			lyricist: { topPercent: 20 },
		},
		boost: {
			quota: { base: 6, inactive: 3, max: 12, upvotedLyricsPerSeal: 2 },
			rankingBonus: 1.5,
		},
		featured: { maxSlots: 5 },
		display: {
			inlineGlyphs: 1,
			rarityThreshold: 0.1,
			categoryOrder: [
				"supporter",
				"tier",
				"output",
				"craft",
				"coverage",
				"curation",
				"acclaim",
				"consistency",
				"special",
			],
		},
		seal: { label: "Better Lyrics Council Approved (BLCA)" },
		badges: {
			firefighterMinDemand: 3,
			rarityCommonLanguages: [
				"en",
				"ja",
				"es",
				"ko",
				"zh",
				"ms",
				"ru",
				"pt",
				"id",
				"hi",
				"vi",
				"fr",
			],
			fanFavoriteMinNet: 50,
			flawlessMinVotes: 5,
			perfectionistMinScore: 0.9,
			tastemaker: { winnerScore: 0.9, earlyWindow: 3 },
			earlyAdopterCutoff: 1790812800,
		},
	},

	// Crowd-ranked lyric sources. Priors are keyed by the extension's LyricSourceKey and seeded from its
	// default order (1 - index/15); bump priorsVersion whenever they change.
	providerRanking: {
		providerVoting: true,
		priorsVersion: 1,
		w: 2,
		priors: {
			"bLyrics-richsynced": 1,
			"unison-richsynced": 14 / 15,
			"spicy-richsynced": 13 / 15,
			"binimum-richsynced": 12 / 15,
			"unison-wordsynced": 11 / 15,
			"portato-richsynced": 10 / 15,
			"bLyrics-synced": 9 / 15,
			"unison-synced": 8 / 15,
			"spicy-synced": 7 / 15,
			"yt-captions": 6 / 15,
			"binimum-synced": 5 / 15,
			"lrclib-synced": 4 / 15,
			"legato-synced": 3 / 15,
			"yt-lyrics": 2 / 15,
			"unison-plain": 1 / 15,
			"lrclib-plain": 0,
		},
		maxEntries: 50,
		// Counted voters who must each have seen a source key serving an entry before the entry is
		// listed under that key and ranks at its prior.
		minClaimVoters: 2,
		// A sealed Unison lyric's lift on the prior scale. Under one prior step (1/15), so it never
		// reorders unvoted sources; the seal still proves the lyric (see scoreParts).
		sealBonus: 1 / 30,
		// Bounds on new entries, which any vote or report can create: per video, and per key per day.
		entryCaps: { perVideo: 100, perKeyPerDay: 200 },
		maxLineCount: 10_000,
		cacheTtlSeconds: 3600,
		reportHide: {
			threshold: 3,
			reasons: ["wrong_song"],
		},
		refresh: {
			intervalMs: 5000,
			/** Videos per push; capped at the Worker's limit of 100 whatever an override says. */
			batch: 100,
			// The Worker parses and re-serialises each push inside a 25 ms CPU budget, so keep them small.
			maxBodyBytes: 1024 * 1024,
			timeoutMs: 5000,
			/** Queued videos left after a flush above which each flush logs a backlog warning. */
			backlogWarn: 1000,
		},
	},

	exploration: {
		enabled: true,
		epsilon: { low: 0.3, medium: 0.1, high: 0.03 },
		coldMaxVotes: 5,
		minSubmitterReputation: 0.5,
		maxChallengers: 10,
	},

	thresholdAudit: {
		enabled: true,
		schedule: "0 9 * * *",
		driftTolerance: 0.1,
		targets: {
			minVotesForConfidence: { targetFraction: 0.25, floor: 2, ceil: 10 },
			autoHideMinVotes: { targetFraction: 0.15, floor: 2, ceil: 10 },
			reportsThreshold: { targetFraction: 0.15, floor: 2, ceil: 10 },
			voteBudgetDown: { targetFraction: 0.005, floor: 3, ceil: 10 },
		},
	},

	search: {
		defaultLimit: 20,
		maxLimit: 50,
		minQueryLength: 2,
		similarityThreshold: 0.15,
		strongMatch: 0.5,
	},

	feed: {
		defaultLimit: 20,
		maxLimit: 50,
		maxArtists: 20,
		globalCacheTtl: 300, // 5 min Redis cache for global feed
	},

	cache: {
		ttlSeconds: 604800, // 1 week
		bulkEvict: { batch: 50, gapMs: 100 },
	},

	http: {
		maxBodyBytes: 8 * 1024 * 1024,
		compressMinBytes: 1024,
	},

	rateLimit: {
		read: {
			maxRequests: 600,
			windowSeconds: 60,
		},
		// One SPA page fans out into many cover reads; a forged header only earns this bounded budget
		spaReadScale: 5,
		write: {
			maxRequests: 10,
			windowSeconds: 60,
		},
		suggest: {
			maxRequests: 60,
			windowSeconds: 60,
		},
	},

	matching: {
		durationTolerance: 2, // ±2 seconds for duration matching
	},

	validation: {
		ttml: {
			maxSizeBytes: 5 * 1024 * 1024,
			minSizeBytes: 50,
		},
		song: {
			maxLength: 500,
		},
		artist: {
			maxLength: 500,
		},
		album: {
			maxLength: 500,
		},
		duration: {
			min: 1,
			max: 60 * 60, // 1 hour in seconds
		},
		report: {
			maxDetailsLength: 1000,
		},
	},

	auth: {
		session: {
			ttlSeconds: 30 * 24 * 60 * 60,
		},
		challenge: {
			ttlSeconds: 5 * 60,
		},
		nickname: {
			pattern: "^[A-Za-z0-9_]{3,20}$",
			reserved: new Set<string>([
				"admin",
				"administrator",
				"mod",
				"moderator",
				"support",
				"staff",
				"official",
				"system",
				"root",
				"superuser",
				"owner",
				"unison",
				"betterlyrics",
				"better_lyrics",
				"youtube",
				"ytmusic",
				"spotify",
				"lyrics",
				"anonymous",
				"anon",
				"user",
				"guest",
				"null",
				"undefined",
				"deleted",
				"banned",
				"bot",
				"api",
				"www",
				"app",
				"server",
				"boidu",
			]),
			check: { maxRequests: 30, windowSeconds: 60 },
			write: { maxRequests: 5, windowSeconds: 3600 },
		},
	},

	keyOrigins: {
		retentionSec: 30 * 86400,
	},

	dump: {
		minBytes: 1 * 1024 * 1024,
		retentionDays: 7,
	},

	translation: {
		provider: "google-lyrics-translate",
		parserVersion: 2,
		positiveTtlSeconds: 5 * 365 * 24 * 60 * 60, // ~5 years; translations are effectively permanent
		negativeTtlSeconds: 30 * 24 * 60 * 60, // confirmed deterministic failure: suppress ~a month
		negativeThreshold: 3, // deterministic parse failures before a song is suppressed
		maxLines: 200,
		maxLineLength: 500,
		maxLangLength: 35,
		userAgent:
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
	},

	binilink: {
		baseUrl: "https://link.binimum.org",
		userAgent: "Unison (+https://unison.betterlyrics.org)",
		timeoutMs: 1500,
		pauseSec: 30,
		maxPauseSec: 300,
		pendingRetryAfterSec: 2,
		trackTtlSec: 30 * 24 * 60 * 60,
		missTtlSec: 24 * 60 * 60,
		videoTtlSec: 24 * 60 * 60,
	},

	council: {
		bookmarkTtlSec: 3 * 24 * 60 * 60,
		bookmarkCap: 5,
		queueLimit: 200,
		eventsPageSize: 50,
		write: { maxRequests: 60, windowSeconds: 60 },
		flagsCacheTtlSec: 7 * 24 * 60 * 60,
		metadataApprovals: 3,
		reportFlags: { removals: 3, historySec: 24 * 60 * 60 },
		voteCases: { downvoterLimit: 50 },
	},

	exam: {
		cutoffPct: 0.85,
		// >1 makes a wrong seal cost more than a wrong reject; over-sealing is what the exam screens out.
		overSealPenaltyRatio: 2.0,
		timeLimitSec: 25 * 60,
		tokenTtlSec: 24 * 60 * 60,
		retakeCooldownSec: 183 * 24 * 60 * 60,
		// Draw shape and presentation order; a repeated category interleaves clips (see drawQuestions).
		draw: [
			{ category: "seal-or-not", count: 1 },
			{ category: "is-exceptional", count: 1 },
			{ category: "a-vs-b", count: 1 },
			{ category: "is-exceptional", count: 1 },
			{ category: "what-holds-back", count: 1 },
			{ category: "is-exceptional", count: 1 },
			{ category: "seal-or-not", count: 1 },
			{ category: "is-exceptional", count: 1 },
			{ category: "what-holds-back", count: 1 },
			{ category: "trap-exception", count: 1 },
			{ category: "seal-discipline", count: 1 },
			{ category: "scenario", count: 1 },
			{ category: "capstone", count: 1 },
		],
	},
} as const

const loaded = applyOverrides(
	defaults,
	["voteIntegrity", "freshKey", "standing", "voteBudget", "board", "providerRanking"],
	"VOTE_INTEGRITY_OVERRIDES",
	process.env.VOTE_INTEGRITY_OVERRIDES,
	["providerRanking.w", "providerRanking.priors"]
)

export const config = loaded.config
export const configOverridesActive = loaded.active

export type Config = typeof config
