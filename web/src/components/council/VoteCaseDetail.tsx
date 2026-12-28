import { Tooltip } from "@/components/Tooltip"
import { useOpenInYouTubeMusic } from "@/hooks/useOpenInYouTubeMusic"
import { flagConflict } from "@/lib/council-flags"
import type { CouncilFlag, VoteCaseVotes } from "@/lib/council-types"
import { formatElapsed, plural } from "@/lib/format"
import { IconEyeOff } from "@tabler/icons-react"
import { ActionBar } from "./ActionBar"
import { Voters } from "./FlagDetail"
import { LyricPreview } from "./LyricPreview"
import { BlockHead, Chip, DetailCard, DetailHeader, PersonCard } from "./detail-parts"

interface VoteCaseDetailProps {
  item: CouncilFlag & { votes: VoteCaseVotes }
  needed: number
  now: number
  meKeyId: string
  onHide: () => void
  onKeep: (note: string | null) => void
  busy: boolean
}

const STANDING_HINT =
  "Voters with standing agreed early with the community on past lyrics. Enough of their downvotes hide a lyric without the council."

export function VoteCaseDetail({ item, needed, now, meKeyId, onHide, onKeep, busy }: VoteCaseDetailProps) {
  useOpenInYouTubeMusic(item.videoId)
  const conflict = flagConflict(item)
  const hid = item.removers.some((p) => p.keyId === meKeyId)
  const { votes } = item
  const downvoters = votes.downvoters.flatMap((d) => (d.voter ? [{ ...d, voter: d.voter }] : []))

  return (
    <DetailCard
      actions={
        <ActionBar
          key={item.id}
          primary={{
            label: "Hide",
            icon: IconEyeOff,
            shortcut: "A",
            confirmTitle: "Hide this lyric?",
            confirmBody:
              "Once enough members agree, the lyric drops out of lookups. Nothing is deleted. Its submitter loses reputation while it stays hidden.",
            confirmLabel: "Hide",
            unavailable: conflict ?? (hid ? "You voted to hide" : null),
          }}
          onPrimary={onHide}
          reject={{
            label: "Keep",
            submitLabel: "Keep",
            hint: "Keeping closes the case. The lyric stays visible.",
            unavailable: conflict,
            submitVariant: "fill",
            noteLabel: "Why keep it? (optional)",
            placeholder: "For example: the lyrics match the song",
          }}
          onReject={onKeep}
          busy={busy}
        />
      }
    >
      <DetailHeader
        videoId={item.videoId}
        title={item.song}
        artist={item.artist}
        aiGenerated={item.aiGenerated}
        chips={
          <Chip>
            Hide {item.removers.length} of {needed}
          </Chip>
        }
      />
      <div>
        <BlockHead title="Submitter" />
        {item.submitter ? (
          <PersonCard person={item.submitter} sub={`Case opened ${formatElapsed(now - item.openedAt)} ago`} />
        ) : (
          <p className="text-[13px] text-unison-text-muted">The submitter account no longer exists.</p>
        )}
      </div>
      <div>
        <BlockHead title="Votes" />
        <div className="flex flex-wrap gap-2">
          <Chip>{votes.down} down</Chip>
          <Chip>{votes.up} up</Chip>
          <Chip>Score {votes.effectiveScore.toFixed(2)}</Chip>
          <Tooltip label={STANDING_HINT}>
            <span className="inline-flex">
              <Chip>{votes.standingDown} with standing</Chip>
            </span>
          </Tooltip>
        </div>
      </div>
      <div>
        <BlockHead
          title="Downvoters"
          aside={
            votes.down > downvoters.length ? `First ${downvoters.length}` : plural(downvoters.length, "voter", "voters")
          }
        />
        <div className="flex flex-col gap-3">
          {downvoters.map((d) => (
            <PersonCard
              key={d.voter.keyId}
              person={d.voter}
              sub={[`Key ${plural(d.keyAgeDays, "day", "days")} old`, d.standing ? "Has standing" : null]
                .filter(Boolean)
                .join(" · ")}
            />
          ))}
        </div>
      </div>
      <Voters title="Voted to hide" people={item.removers} meKeyId={meKeyId} />
      <Voters title="Voted to keep" people={item.keepers} meKeyId={meKeyId} />
      <LyricPreview key={item.id} lyricId={item.lyricsId} videoId={item.videoId} />
    </DetailCard>
  )
}
