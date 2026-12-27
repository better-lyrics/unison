export type LyricsFormat = "ttml" | "lrc" | "plain"
export type SyncType = "richsync" | "linesync" | "plain"
export type Confidence = "low" | "medium" | "high"

export interface SongLeaderboardEntry {
  videoId: string
  song: string
  artist: string
  thumbnailUrl: string | null
  demand: number
  requestCount: number
  section: "most_wanted" | "needs_fixing"
  rank: number
}

export interface LeaderboardBadge {
  key: string
  name: string
  tier?: number
}

export interface CuratorLeaderboardEntry {
  keyId: string
  displayName: string
  reputation: number
  score: number
  submissionCount: number
  totalUpvotes: number
  rank: number
  community?: boolean
  discordLinked: boolean
  tier?: string | null
  topBadge?: LeaderboardBadge | null
  featured?: LeaderboardBadge[]
  badgeCount?: number
  avatarUrl?: string | null
}

export interface SongsLeaderboardResponse {
  mostWanted: SongLeaderboardEntry[]
  needsFixing: SongLeaderboardEntry[]
}

export interface CuratorsLeaderboardResponse {
  curators: CuratorLeaderboardEntry[]
}

export type ApiEnvelope<T> = { success: true; data: T } | { success: false; error: string }

export interface UserStats {
  keyId: string
  displayName: string
  handle?: string | null
  community?: boolean
  lastVoteAt: number | null
  discordLinked: boolean
  avatarUrl?: string | null
  banner?: { videoId: string; artworkUrl: string }
  discord?: { id: string; username: string }
}

export interface ProfileSettings {
  banner: string | null
  showDiscord: boolean
}

export interface RankedUserStats extends UserStats {
  ranked: true
  reputation: number
  score: number
  submissionCount: number
  totalUpvotes: number
  rank: number
}

export interface UnrankedUserStats extends UserStats {
  ranked: false
}

export type UserRankResponse = RankedUserStats | UnrankedUserStats

export interface UserSubmission {
  id: number
  videoId: string
  song: string
  artist: string
  aiGenerated?: boolean
  album?: string
  duration: number
  format: "ttml" | "lrc" | "plain"
  syncType: SubmissionSyncType
  language?: string
  effectiveScore: number
  voteCount: number
  confidence: "low" | "medium" | "high"
  createdAt: number
  hidden: boolean
}

export type SubmissionSyncType = "richsync" | "linesync" | "plain"
export type SubmissionSort = "newest" | "oldest" | "most_votes" | "least_votes"

export interface UserSubmissionsResponse {
  submissions: UserSubmission[]
  nextCursor?: string
}

export interface LyricsSearchHit {
  id: number
  videoId: string
  song: string
  artist: string
  aiGenerated?: boolean
  album?: string
  isrc?: string
  duration: number
  format: LyricsFormat
  language?: string
  syncType: SyncType
  score: number
  effectiveScore: number
  voteCount: number
  confidence: Confidence
  matchScore?: number
}

export interface VariantSubmitter {
  keyId: string
  reputation: number
  displayName: string
  tier: TierName | null
  level: number
  levelProgress?: number
  badgeCount: number
  topBadge: LeaderboardBadge | null
  featured: LeaderboardBadge[]
  avatarUrl?: string | null
}

export interface MarkActor {
  keyId: string
  displayName: string
  tier: TierName | null
  level: number
  badgeCount: number
  topBadge: LeaderboardBadge | null
  avatarUrl?: string | null
}

export interface Mark {
  type: string
  label: string
  icon: string
  by?: MarkActor
  at?: number
}

export interface FeedEntry {
  id: number
  videoId: string
  song: string
  artist: string
  format: LyricsFormat
  syncType: SyncType
  createdAt: number
  voteCount?: number
  marks?: Mark[]
  submitter?: MarkActor
}

export type SealedSort = "recently-sealed" | "top-rated"
export type SealedSyncFilter = "richsync" | "linesync"

export interface Page<T> {
  items: T[]
  nextCursor: string | null
}

export interface VariantSummary {
  id: number
  videoId: string
  song: string
  artist: string
  aiGenerated?: boolean
  album?: string
  isrc?: string
  format: LyricsFormat
  language?: string
  syncType: SyncType
  score: number
  effectiveScore: number
  voteCount: number
  confidence: Confidence
  hidden: boolean
  submitter?: VariantSubmitter
  marks?: Mark[]
  userVote?: 1 | -1 | null
}

export type PendingReason = "sealed" | "flagged" | "large_text_drift" | "large_timing_drift" | "suggested"

export type SuggestionDecider = "owner" | "council"

export interface RevisionSuggestion {
  id: number
  revNo: number
  author: { displayName: string } | null
  authorKeyId: string | null
  authorAvatarUrl: string | null
  note: string | null
  pendingReason: PendingReason
  sealed: boolean
  createdAt: number
  councilDecidesAt: number | null
  rejectNoteMaxLength: number
  decider: SuggestionDecider
}

export interface VariantPendingRevision {
  revNo: number
  pendingReason: PendingReason
}

export interface VariantRevision {
  revNo: number
  updatedAt: number
  pending?: VariantPendingRevision | null
  suggestion?: RevisionSuggestion
  editors?: RevisionEditor[]
}

export interface RevisionEditor {
  keyId: string
  displayName: string
  avatarUrl: string | null
}

export interface VariantFull extends VariantSummary {
  lyrics: string
  revision?: VariantRevision
}

export interface QueueEntry {
  rank: number
  videoId: string
  song: string
  artist: string
  thumbnailUrl: string | null
  demand: number
  requestCount: number
}

export type TierName = "lyricist" | "elite" | "master" | "grandmaster" | "legendary"

export interface BadgeImage {
  color: string
  mono: string
  silhouette: string
}

export interface BadgeTier {
  level: number
  name?: string
  threshold: number
  image?: BadgeImage
}

export interface BadgeCta {
  url: string
  locked: string
  past: string
  join: string
  again: string
}

export interface BadgeDef {
  key: string
  name: string
  description: string
  category: string
  kind: "title" | "medal" | "special"
  tiers?: BadgeTier[]
  secret?: boolean
  rarity?: number
  image: BadgeImage
  cta?: BadgeCta
}

export interface BadgeDisplay {
  inlineGlyphs: number
  featuredMax: number
  rarityThreshold: number
  categoryOrder: string[]
}

export interface BadgeCatalogue {
  badges: BadgeDef[]
  display: BadgeDisplay
}

export interface BadgeProgress {
  current: number
  next: number | null
}

export interface UserBadge {
  key: string
  earned: boolean
  earnedAt?: number
  endedAt?: number
  tier?: number
  progress?: BadgeProgress
  featured: boolean
}

export interface ExpertiseEntry {
  scope: "artist" | "language"
  name: string
  rank: number
}

export interface UserGamification {
  keyId: string
  level: number
  xp: number
  xpForNext: number | null
  xpFloor: number
  tier: TierName | null
  tierRank: number | null
  badges: UserBadge[]
  featured: string[]
  counts: { earned: number; total: number }
  topExpertise?: ExpertiseEntry[]
}

export interface DumpManifest {
  schema_version: 1
  generated_at: string
  sha256: string
  bytes: number
  dump_url: string
  latest_url: string
  row_counts: {
    lyrics: number
    requested_songs: number
    lyrics_requests: number
  }
  format: string
  license: string
  attribution_text: string
}

export interface AvatarPreset {
  id: string
  label: string
  url: string
}

export interface AvatarCatalogue {
  presets: AvatarPreset[]
  display: { cdnBase: string; artworkSize: number }
}

export type AvatarChoice =
  | { type: "preset"; ref: string }
  | { type: "song"; ref: string }
  | { type: "discord" }
  | { type: "default" }

export type NotificationKind =
  | "suggestion_new"
  | "suggestion_deadline"
  | "suggestion_council_decided"
  | "suggestion_approved"
  | "suggestion_rejected"

export type NotificationGroup = "lyrics" | "suggestions"

export interface NotificationActor {
  keyId: string
  displayName: string
  avatarUrl: string | null
}

export interface NotificationItem {
  id: number
  kind: NotificationKind
  group: NotificationGroup
  createdAt: number
  unread: boolean
  refStatus: string | null
  actor: NotificationActor | null
  song: { lyricsId: number; videoId: string; song: string; artist: string } | null
  data: {
    revisionId: number
    revNo?: number
    note?: string | null
    decidesAt?: number
    outcome?: "approved" | "rejected"
    decidedBy?: "owner" | "council"
  }
}

export interface NotificationList {
  unread: number
  items: NotificationItem[]
}

export interface NotificationSettings {
  discordDm: boolean
}
