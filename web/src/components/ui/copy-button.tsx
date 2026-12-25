import * as React from "react"
import { CheckIcon, CopyIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { copyText } from "@/lib/copy"
import { cn } from "@/lib/utils"

/**
 * Copies text and answers right where you clicked: the icon turns into a check and the label
 * into "Copied" for a moment, instead of a notification in a far corner. Screen readers hear
 * "Copied" through a live region. A failed copy still says so loudly.
 */
function CopyButton({
  text,
  label = "Copy",
  onCopied,
  className,
  ...props
}: { text: string | (() => string | undefined); label?: string; onCopied?: () => void } & Omit<
  React.ComponentProps<typeof Button>,
  "onClick" | "children"
>) {
  const [done, setDone] = React.useState(false)
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined)
  React.useEffect(() => () => clearTimeout(timer.current), [])
  const iconOnly = props.size === "icon" || props.size === "icon-sm"
  return (
    <Button
      type="button"
      className={cn(done && "text-success-text hover:text-success-text", className)}
      onClick={async (e) => {
        const value = typeof text === "function" ? text() : text
        if (!value) return
        if (!(await copyText(value, e.currentTarget))) {
          toast.error("Couldn't copy – select the text and copy it by hand")
          return
        }
        setDone(true)
        onCopied?.()
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setDone(false), 1600)
      }}
      {...props}
    >
      <span className="relative inline-flex size-4 items-center justify-center" aria-hidden>
        <CopyIcon
          className={cn(
            "absolute transition-[opacity,transform] duration-200 ease-out",
            done ? "scale-50 opacity-0" : "scale-100 opacity-100",
          )}
        />
        <CheckIcon
          className={cn(
            "absolute transition-[opacity,transform] duration-200 ease-out",
            done ? "scale-100 opacity-100" : "scale-50 opacity-0",
          )}
        />
      </span>
      {/* both labels share one grid cell, so the button keeps its width when the text changes */}
      {!iconOnly && (
        <span className="grid text-left" aria-hidden={done}>
          <span className={cn("col-start-1 row-start-1", done && "invisible")}>{label}</span>
          <span className={cn("col-start-1 row-start-1", !done && "invisible")} aria-hidden>
            Copied
          </span>
        </span>
      )}
      <span className="sr-only" aria-live="polite">
        {done ? "Copied" : ""}
      </span>
    </Button>
  )
}

export { CopyButton }
