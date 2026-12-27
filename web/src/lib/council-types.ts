import type { ReportReason } from "./report-reasons"
import type { Confidence, LeaderboardBadge, LyricsFormat, PendingReason, SyncType, TierName } from "./types"

export interface Person {
  userId: number
  keyId: string
  displayName: string
  handle: string | null
  avatarUrl: string | null
}

export interface CouncilPerson extends Person {
  tier: TierName | null
  badgeCount: number
  topBadge: LeaderboardBadge | null
  featured: LeaderboardBadge[]
}

export interface BookmarkView {
  id: number
  holder: CouncilPerson
  createdAt: number
  expiresAt: number
}

export type BookmarkItemType = "seal" | "edit"

export interface CouncilBookmark extends BookmarkView {
  itemType: BookmarkItemType
  itemId: number
  lyricsId: number
}

export interface QueueSubmitter extends CouncilPerson {
  reputation: number
  submissions: number
  sealed: number
}

export interface QueueFlag {
  code: string
  label: string
}

export interface QueueItem {
  id: number
  videoId: string
  song: string
  artist: string
  format: LyricsFormat
  syncType: SyncType
  language: string | null
  confidence: Confidence
  score: number
  upvotes: number
  downvotes: number
  voteCount: number
  createdAt: number
  variants: number
  requestsFilled: number
  flags: QueueFlag[]
  submitter: QueueSubmitter | null
  bookmark: BookmarkView | null
}

export interface EditItem {
  lyricsId: number
  revisionId: number
  revNo: number
  liveRevNo: number
  videoId: string
  song: string
  artist: string
  aiGenerated?: boolean
  format: LyricsFormat
  pendingReason: PendingReason
  jevProbability: number | null
  textDrift: number
  timingDrift: number
  createdAt: number
  author: CouncilPerson | null
  suggestion?: boolean
  ownerless?: boolean
  authorNote?: string | null
  bookmark: BookmarkView | null
}

export interface EditThresholds {
  textDrift: number
  timingDrift: number
  jevFlag: number
  ownerDecisionSec: number
}

export interface SongMetadata {
  song: string
  artist: string
  album: string | null
}

export interface MetadataItem {
  id: number
  videoId: string
  lyricsId: number
  song: string
  artist: string
  aiGenerated?: boolean
  proposed: SongMetadata
  before: SongMetadata
  proposer: CouncilPerson | null
  approvers: CouncilPerson[]
  createdAt: number
  bookmark: null
}

export interface MetadataPayload {
  items: MetadataItem[]
  needed: number
}

export interface FlagReport {
  id: number
  reason: ReportReason
  details: string | null
  reporter: CouncilPerson | null
  createdAt: number
}

export type FlagSource = "reports" | "votes"

export interface VoteCaseDownvoter {
  voter: CouncilPerson | null
  keyAgeDays: number
  standing: boolean
  votedAt: number
}

export interface VoteCaseVotes {
  up: number
  down: number
  standingUp: number
  standingDown: number
  effectiveScore: number
  downvoters: VoteCaseDownvoter[]
}

export interface CouncilFlag {
  id: number
  source: FlagSource
  lyricsId: number
  videoId: string
  song: string
  artist: string
  aiGenerated?: boolean
  submitter: CouncilPerson | null
  openedAt: number
  reports: FlagReport[]
  removers: CouncilPerson[]
  keepers: CouncilPerson[]
  conflict: "submitter" | "reporter" | null
  votes?: VoteCaseVotes
  bookmark: null
}

export interface FlagsPayload {
  items: CouncilFlag[]
  needed: number
}

export interface FlagVoteResult {
  status: "open" | "removed" | "kept" | "hidden"
  removals: number
  keeps: number
  needed: number
}

export interface EditsPayload {
  items: EditItem[]
  thresholds: EditThresholds
}

export type CouncilEventKind =
  | "seal"
  | "unseal"
  | "reject"
  | "unreject"
  | "edit_approve"
  | "edit_reject"
  | "bookmark"
  | "release"
  | "member_add"
  | "member_remove"
  | "applicant_approve"
  | "applicant_reject"
  | "metadata_propose"
  | "metadata_approve"
  | "metadata_reject"
  | "flag_remove"
  | "flag_keep"
  | "vote_case_hide"
  | "vote_case_keep"
  | "vote_strike"
  | "vote_strike_undo"
  | "vote_cohort"
  | "vote_clique"
  | "vote_held_ban"
  | "upload_cohort"

export type CouncilSource = "web" | "discord" | "admin" | "system"

export interface CouncilEvent {
  id: number
  kind: CouncilEventKind
  source: CouncilSource
  at: number
  note: string | null
  undone: boolean
  active: boolean
  refId: number | null
  actor: Person | null
  subject: Person | null
  lyric: { id: number; videoId: string; song: string; artist: string } | null
  heldCount?: number
}

export type EventGroup = "seals" | "rejections" | "edits" | "membership" | "flags" | "strikes"

export interface EventsPage {
  events: CouncilEvent[]
  nextCursor: string | null
}

export interface BoostQuota {
  quota: number
  used: number
  remaining: number
  resetsAt: number
  basis: { active: boolean; upvotedLyrics: number; bonus: number; monthStart: number }
  rule: { base: number; inactive: number; max: number; upvotedLyricsPerSeal: number }
}

export interface DayDecisions {
  day: number
  sealed: number
  rejected: number
  editsReviewed: number
  flags: number
}

export interface CouncilOverview {
  decisionsByDay: DayDecisions[]
  medianDecisionHours: { current: number | null; previous: number | null }
  sealRate: number | null
  sourceSplit: { web: number; discord: number }
  me: {
    quota: BoostQuota
    rejectsThisMonth: number
    editsThisMonth: number
    medianDecisionHours: number | null
    bookmarkCap: number
    bookmarkTtlSec: number
  }
}

export interface RosterMember extends CouncilPerson {
  isYou: boolean
  isAdmin: boolean
  addedAt: number
  quota: BoostQuota
  sealsThisMonth: number
  rejectsThisMonth: number
  editsThisMonth: number
  lastActiveAt: number | null
  weekly: number[]
  lastWeek: { sealed: number; rejected: number; edits: number; flags: number }
}

export type OpinionStance = "support" | "object"

export interface ApplicantView {
  applicantId: number
  discordId: string | null
  keyId: string
  displayName: string
  score: number | null
  maxScore: number | null
  cutoff: number | null
  breakdown: { section: string; score: number; max: number }[]
  submittedAt: number | null
  state: "in_progress" | "pending_review" | "failed" | "approved" | "rejected"
  decidedAt: number | null
  person: CouncilPerson | null
  retakeAt: number | null
  opinions: {
    support: CouncilPerson[]
    object: CouncilPerson[]
    notes: { by: CouncilPerson; stance: OpinionStance; note: string }[]
    mine: OpinionStance | null
  }
}
