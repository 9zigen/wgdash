import * as React from "react"
import { CheckIcon, ChevronDownIcon, DownloadIcon, FileCodeIcon, Undo2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { CodeBlock } from "@/components/ui/code-block"
import { CopyButton } from "@/components/ui/copy-button"

// What the MikroTik and Linux tabs of the config dialog have in common.

/** A command or file name inside running text. */
export function Cmd({ children }: { children: React.ReactNode }) {
  return <code className="rounded bg-chip px-1 py-px font-mono text-xs text-foreground">{children}</code>
}

/** A command to run as it is, with its own copy button. */
export function CommandLine({ command }: { command: string }) {
  return (
    <span className="mt-1.5 flex items-center gap-2 rounded-lg bg-sunk py-1 pr-1 pl-3">
      <code className="min-w-0 flex-1 font-mono text-xs wrap-anywhere text-foreground">{command}</code>
      <CopyButton size="icon-sm" variant="ghost" text={command} aria-label={`Copy ${command}`} />
    </span>
  )
}

export function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <li className="flex gap-2.5">
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-chip text-xs font-medium text-foreground/70">
        {n}
      </span>
      <span className="min-w-0 flex-1 leading-5">{children}</span>
    </li>
  )
}

/** Says that a changed option rewrote the script, then fades. Count up to show it again. */
export function Updated({ count }: { count: number }) {
  return (
    <span role="status">
      {count > 0 && (
        <span
          key={count}
          className="inline-flex items-center gap-1 text-xs font-normal text-success-text motion-safe:animate-out motion-safe:delay-[1500ms] motion-safe:duration-700 motion-safe:fill-mode-forwards motion-safe:fade-out"
        >
          <CheckIcon className="size-3.5" /> updated
        </span>
      )}
    </span>
  )
}

export function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }))
  const a = Object.assign(document.createElement("a"), { href: url, download: name })
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Something most people don't need to see, folded away. Opening it scrolls it into view. */
function Fold({
  icon,
  title,
  hint,
  children,
}: {
  icon: React.ReactNode
  title: string
  hint: string
  children: React.ReactNode
}) {
  return (
    <details
      className="group rounded-xl bg-sunk"
      onToggle={(e) => e.currentTarget.open && e.currentTarget.scrollIntoView({ block: "nearest" })}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl p-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden [&>svg]:size-4 [&>svg]:shrink-0">
        {icon}
        <span>
          {title} <span className="font-normal text-muted-foreground">{hint}</span>
        </span>
        <ChevronDownIcon className="ml-auto text-muted-foreground transition-transform group-open:rotate-180" />
      </summary>
      <div className="grid gap-2 px-3 pb-3">{children}</div>
    </details>
  )
}

export function ViewScript({ script }: { script: string }) {
  return (
    <Fold icon={<FileCodeIcon />} title="View the script" hint="everything it will run">
      <CodeBlock text={script} label="Setup script" className="max-h-72 p-0" />
    </Fold>
  )
}

/** The script that takes everything back. The children say how to run it and what stays. */
export function UndoScript({ script, file, children }: { script: string; file: string; children?: React.ReactNode }) {
  return (
    <Fold icon={<Undo2Icon />} title="Undo script" hint="removes only what this script added">
      {children && <div className="text-xs leading-relaxed text-muted-foreground">{children}</div>}
      <CodeBlock text={script} label="Undo script" className="max-h-48 p-0" />
      <div className="flex gap-2">
        <CopyButton size="sm" variant="outline" text={script} />
        <Button size="sm" variant="outline" onClick={() => download(file, script)}>
          <DownloadIcon /> Download
        </Button>
      </div>
    </Fold>
  )
}
