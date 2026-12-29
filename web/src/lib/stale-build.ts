const RELOADED_AT = "unison:stale-build-reload"
const RETRY_AFTER_MS = 30_000

/**
 * A tab opened before a deploy asks for page code that no longer exists, and a reload gets the new
 * build. Returns false, and stays put, when that was just tried or the server cannot be reached.
 */
export async function reloadForNewBuild(): Promise<boolean> {
  const last = Number(sessionStorage.getItem(RELOADED_AT) ?? 0)
  if (Date.now() - last < RETRY_AFTER_MS) return false
  const reachable = await fetch("/health", { cache: "no-store" }).then(
    (res) => res.ok,
    () => false,
  )
  if (!reachable) return false
  sessionStorage.setItem(RELOADED_AT, String(Date.now()))
  window.location.reload()
  return true
}
