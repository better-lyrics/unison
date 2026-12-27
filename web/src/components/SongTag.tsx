import { cn } from "@/lib/cn"
import type { ReactNode } from "react"

interface SongTagProps {
  className?: string
}

function SongTag({ className, children }: SongTagProps & { children: ReactNode }) {
  return (
    <span
      className={cn(
        "relative shrink-0 rounded bg-white/[0.08] px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-(--ink-2) [text-shadow:none]",
        className,
      )}
    >
      {children}
    </span>
  )
}

export function HiddenTag() {
  return <SongTag>hidden</SongTag>
}

export function AiTag({ className }: SongTagProps) {
  return (
    <SongTag className={className}>
      <span aria-hidden>AI</span>
      <span className="sr-only">AI-generated</span>
    </SongTag>
  )
}
