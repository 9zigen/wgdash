// After an update, a tab that was open before it asks for page files that are gone. Loading the
// dashboard again fixes that.

const KEY = "wgdash-reloaded"
/** A second failure this soon has another cause, and loading again would only go round in circles. */
const AGAIN_MS = 60_000

export function mayReload(store: Pick<Storage, "getItem" | "setItem">, now: number): boolean {
  try {
    if (now - Number(store.getItem(KEY) ?? 0) < AGAIN_MS) return false
    store.setItem(KEY, String(now))
    return true
  } catch {
    // without a note of the last time, it might never stop
    return false
  }
}

let reloading = false
export const isReloading = () => reloading

export function reloadWhenOutdated() {
  window.addEventListener("vite:preloadError", () => {
    if (reloading || !mayReload(sessionStorage, Date.now())) return
    reloading = true
    location.reload()
  })
}
