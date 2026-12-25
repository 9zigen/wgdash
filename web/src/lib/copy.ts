/**
 * Copies text to the clipboard. Browsers only offer the clipboard API over HTTPS and on localhost, and
 * the dashboard is often opened over plain HTTP through the VPN, so this falls back to the old way:
 * select the text in a hidden field and copy that. near is the element that was clicked; the field
 * goes into the same dialog, which would otherwise take the focus back.
 */
export async function copyText(text: string, near: Element): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // not available or not allowed
  }
  const focused = document.activeElement as HTMLElement | null
  const field = document.createElement("textarea")
  field.value = text
  field.readOnly = true
  field.setAttribute("aria-hidden", "true")
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0"
  ;(near.closest("[role=dialog]") ?? document.body).append(field)
  field.select()
  try {
    return document.execCommand("copy")
  } catch {
    return false
  } finally {
    field.remove()
    focused?.focus({ preventScroll: true })
  }
}
