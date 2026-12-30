const RELOADED_AT = "unison:stale-build-reload"
const RETRY_AFTER_MS = 30_000
const HEALTH_TIMEOUT_MS = 3000

/**
 * A tab opened before a deploy asks for page code that no longer exists, and a reload gets the new
 * build. Returns false, and stays put, when that was just tried or the server cannot be reached.
 */
export async function reloadForNewBuild(): Promise<boolean> {
  try {
    const last = Number(sessionStorage.getItem(RELOADED_AT) ?? 0)
    if (Date.now() - last < RETRY_AFTER_MS) return false
    const signal = AbortSignal.timeout(HEALTH_TIMEOUT_MS)
    const health = await fetch("/health", { cache: "no-store", signal })
    if (!health.ok) return false
    sessionStorage.setItem(RELOADED_AT, String(Date.now()))
  } catch (error) {
    console.error("Could not check for a new build", error)
    return false
  }
  window.location.reload()
  return true
}
