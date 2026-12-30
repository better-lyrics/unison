import { reloadForNewBuild } from "@/lib/stale-build"
import { useEffect, useState } from "react"
import { EmptyState } from "./EmptyState"
import { buttonClass } from "./ui"

export function PageLoadFailed() {
  const [stuck, setStuck] = useState(false)

  useEffect(() => {
    reloadForNewBuild().then((reloading) => setStuck(!reloading))
  }, [])

  if (!stuck) return null
  return (
    <EmptyState title="Could not load this page">
      <button type="button" className={buttonClass("fill")} onClick={() => window.location.reload()}>
        Try again
      </button>
    </EmptyState>
  )
}
