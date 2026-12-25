import * as React from "react"

import { ChevronDownIcon } from "lucide-react"

import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"

// A Field labels the control inside it: Input, Textarea, SelectTrigger and ToggleGroup pick up
// the generated id (or the given htmlFor) and point aria-describedby at the hint.
type FieldIds = { id: string; labelId: string; hintId?: string }
const FieldContext = React.createContext<FieldIds | null>(null)

/** Props a form control spreads under its own, so explicit props still win. */
export function useFieldControl() {
  const f = React.useContext(FieldContext)
  return { id: f?.id, "aria-describedby": f?.hintId }
}

/** For a group of controls (a ToggleGroup): it is labelled by the Field's label instead. */
export function useFieldGroup() {
  const f = React.useContext(FieldContext)
  return f ? { "aria-labelledby": f.labelId, "aria-describedby": f.hintId } : {}
}

export function Field({
  label,
  hint,
  htmlFor,
  className,
  children,
}: {
  label: React.ReactNode
  hint?: React.ReactNode
  htmlFor?: string
  className?: string
  children: React.ReactNode
}) {
  const uid = React.useId()
  const ids = React.useMemo<FieldIds>(
    () => ({ id: htmlFor ?? `${uid}-control`, labelId: `${uid}-label`, hintId: hint ? `${uid}-hint` : undefined }),
    [uid, htmlFor, hint],
  )
  return (
    <div className={cn("grid content-start gap-2", className)}>
      <Label id={ids.labelId} htmlFor={ids.id}>
        {label}
      </Label>
      <FieldContext.Provider value={ids}>{children}</FieldContext.Provider>
      {hint && (
        <p id={ids.hintId} className="text-xs leading-relaxed text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  )
}

// The switch inside a SwitchRow is named by the row's title and described by its text, so a
// screen reader says "Host firewall, switch, off" and then the explanation, not one long name.
const SwitchRowContext = React.createContext<{ "aria-labelledby": string; "aria-describedby"?: string } | null>(null)
export const useSwitchRow = () => React.useContext(SwitchRowContext) ?? {}

export function SwitchRow({
  title,
  description,
  children,
}: {
  title: React.ReactNode
  description?: React.ReactNode
  children: React.ReactNode
}) {
  const id = React.useId()
  const ids = React.useMemo(
    () => ({ "aria-labelledby": `${id}-title`, "aria-describedby": description ? `${id}-desc` : undefined }),
    [id, description],
  )
  return (
    <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl bg-sunk p-3 transition-colors hover:bg-chip">
      <div className="grid gap-1">
        <span id={ids["aria-labelledby"]} className="text-sm font-medium">
          {title}
        </span>
        {description && (
          <span id={ids["aria-describedby"]} className="text-xs leading-relaxed text-muted-foreground">
            {description}
          </span>
        )}
      </div>
      <SwitchRowContext.Provider value={ids}>{children}</SwitchRowContext.Provider>
    </label>
  )
}

/**
 * The "More options / Fewer options" disclosure used by the long forms. While closed, `summary`
 * says what is behind it (or what it is currently set to), so nothing is hidden silently.
 */
export function MoreToggle({
  open,
  onToggle,
  controls,
  summary,
}: {
  open: boolean
  onToggle: () => void
  /** id of the element it shows and hides */
  controls: string
  summary: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-controls={controls}
      className="flex items-center gap-3 rounded-2xl bg-sunk p-4 text-left transition-colors outline-none hover:bg-chip focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="grid flex-1 gap-0.5">
        <span className="text-sm font-semibold">{open ? "Fewer options" : "More options"}</span>
        {!open && <span className="text-xs leading-relaxed text-muted-foreground">{summary}</span>}
      </div>
      <ChevronDownIcon className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-180")} />
    </button>
  )
}
