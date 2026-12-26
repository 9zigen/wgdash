import * as React from "react"

/**
 * The page's own address stopped answering the way this page was loaded: it moved between HTTP
 * and HTTPS, or its self-signed certificate was replaced. No request from this page gets through
 * any more, so the app shows where to go, and what to check there, instead of its pages.
 */
export interface Moved {
  /** the address to open, scheme included */
  reopen: string
  /** why: HTTPS was switched, or only the certificate behind it changed */
  reason: "https" | "certificate"
  /** SHA-256 of the self-signed certificate that answers there, when the browser will ask about it */
  fingerprint?: string
  /** whether that warning is certain (self-signed mode) or only possible (Let's Encrypt not issued yet, or opened by address) */
  warns?: "always" | "maybe"
  /** sessions ended with the switch: sign in again there */
  signedOut?: boolean
}

let moved: Moved | null = null
const listeners = new Set<() => void>()

export function setMoved(next: Moved) {
  moved = next
  listeners.forEach((l) => l())
}

export const useMoved = () =>
  React.useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => moved,
  )

/**
 * Whether pasted text holds the expected SHA-256 fingerprint. Browsers show it with colons, with
 * spaces, on several lines or behind a label, so only the hex digits count, and the label's own
 * ("SHA256:") must not shift them.
 */
export function compareFingerprint(pasted: string, expected: string): "empty" | "partial" | "match" | "mismatch" {
  const hex = (s: string) => s.replace(/[^0-9a-f]/gi, "").toUpperCase()
  if (!pasted.trim()) return "empty"
  const got = hex(pasted)
  if (got.includes(hex(expected))) return "match"
  // a whole fingerprint is 64 digits; fewer is one still being typed, or not one at all
  return got.length >= 64 ? "mismatch" : "partial"
}
