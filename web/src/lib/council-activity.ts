import type { CouncilEvent, CouncilEventKind } from "./council-types"

export type DecisionTone = "seal" | "reject" | "edit"

export interface EventWords {
  verb: string
  after?: string
  onOwnLyric?: string
  tone?: DecisionTone
}

export const EVENT_WORDS: Record<CouncilEventKind, EventWords> = {
  seal: { verb: "sealed", onOwnLyric: "sealed it", tone: "seal" },
  unseal: { verb: "lifted the seal on", onOwnLyric: "lifted the seal" },
  reject: { verb: "rejected", onOwnLyric: "rejected it", tone: "reject" },
  unreject: { verb: "undid the rejection of", onOwnLyric: "undid the rejection" },
  edit_approve: { verb: "approved an edit to", onOwnLyric: "approved an edit", tone: "edit" },
  edit_reject: { verb: "rejected an edit to", onOwnLyric: "rejected an edit", tone: "reject" },
  metadata_propose: { verb: "proposed new details for" },
  metadata_approve: { verb: "approved new details for" },
  metadata_reject: { verb: "rejected new details for" },
  flag_remove: { verb: "voted to remove" },
  flag_keep: { verb: "kept" },
  vote_case_hide: { verb: "voted to hide" },
  vote_case_keep: { verb: "kept" },
  bookmark: { verb: "bookmarked" },
  release: { verb: "released" },
  member_add: { verb: "added", after: "to the council" },
  member_remove: { verb: "removed", after: "from the council" },
  applicant_approve: { verb: "approved applicant" },
  applicant_reject: { verb: "turned down applicant" },
  vote_strike: { verb: "discounted fake votes for", tone: "reject" },
  vote_strike_undo: { verb: "restored the votes for" },
  vote_cohort: { verb: "stopped coordinated votes on" },
  vote_clique: { verb: "found a voting clique around" },
  vote_held_ban: { verb: "banned the held keys around" },
  upload_cohort: { verb: "stopped coordinated uploads from" },
}

export const CASE_KINDS: CouncilEventKind[] = ["vote_cohort", "vote_clique", "upload_cohort"]
const STRIKE_KINDS: CouncilEventKind[] = ["vote_strike", ...CASE_KINDS]

export const isStrikeEvent = (event: CouncilEvent): boolean => STRIKE_KINDS.includes(event.kind)

export function canBanHeld(event: CouncilEvent, isAdmin: boolean): boolean {
  return (
    isAdmin &&
    CASE_KINDS.includes(event.kind) &&
    (event.heldCount ?? 0) > 0 &&
    !event.undone &&
    event.active &&
    event.refId !== null
  )
}

const DAY_MS = 86_400_000
const UNDO_WINDOW_SEC = 3 * 86400

const fullDate = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" })

function dayStart(epochSec: number): number {
  const d = new Date(epochSec * 1000)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function groupByDay(events: CouncilEvent[], now: number): { label: string; events: CouncilEvent[] }[] {
  const today = dayStart(now)
  const groups: { label: string; events: CouncilEvent[] }[] = []
  for (const event of events) {
    const start = dayStart(event.at)
    const label = start === today ? "Today" : start === today - DAY_MS ? "Yesterday" : fullDate.format(event.at * 1000)
    const last = groups.at(-1)
    if (last?.label === label) last.events.push(event)
    else groups.push({ label, events: [event] })
  }
  return groups
}

export function canUndo(event: CouncilEvent, meKeyId: string, now: number, isAdmin = false): boolean {
  if (isStrikeEvent(event)) return isAdmin && !event.undone && event.active && event.refId !== null
  return (
    (event.kind === "seal" || event.kind === "reject") &&
    event.actor?.keyId === meKeyId &&
    !event.undone &&
    event.active &&
    event.refId !== null &&
    event.lyric !== null &&
    now - event.at <= UNDO_WINDOW_SEC
  )
}
