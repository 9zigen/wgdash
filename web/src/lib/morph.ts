import { flushSync } from "react-dom"

/**
 * Changes the page so that an element with the same view-transition-name before and after turns from
 * one into the other. Where the browser can't, or motion is not wanted, it just changes.
 */
export function morph(change: () => void) {
  if (!document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return change()
  const transition = document.startViewTransition(() => flushSync(change))
  // the next change may cut this one short, which is fine: the page has changed already
  transition.ready.catch(() => {})
  transition.finished.catch(() => {})
}
