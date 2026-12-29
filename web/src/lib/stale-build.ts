const RELOADED_AT = "unison:stale-build-reload"
const RETRY_AFTER_MS = 30_000

/** A tab opened before a deploy asks for page code that no longer exists; one reload gets the new build. */
export function reloadOnStaleBuild(): void {
  window.addEventListener("vite:preloadError", () => {
    const last = Number(sessionStorage.getItem(RELOADED_AT) ?? 0)
    if (Date.now() - last < RETRY_AFTER_MS) return
    sessionStorage.setItem(RELOADED_AT, String(Date.now()))
    window.location.reload()
  })
}
