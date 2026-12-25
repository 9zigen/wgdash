import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * Read-only config or script text that wraps instead of scrolling sideways. Each source line is
 * its own block with a hanging indent, so a wrapped continuation is visibly not a new line, and
 * selecting and copying gives back the original lines (soft wraps are not copied as newlines).
 * Give a block that scrolls a label: it can then be reached and scrolled with the keyboard.
 */
function CodeBlock({
  text,
  label,
  className,
  ...props
}: { text: string; label?: string } & React.ComponentProps<"pre">) {
  const lines = React.useMemo(() => text.replace(/\n$/, "").split("\n"), [text])
  return (
    <pre
      data-slot="code-block"
      {...(label && { role: "region", "aria-label": label, tabIndex: 0 })}
      className={cn(
        "overflow-y-auto rounded-lg bg-sunk p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      {...props}
    >
      {lines.map((line, i) => (
        <span key={i} className="block min-h-[1lh] pl-[2ch] -indent-[2ch] wrap-anywhere">
          {line}
          {i < lines.length - 1 && "\n"}
        </span>
      ))}
    </pre>
  )
}

export { CodeBlock }
