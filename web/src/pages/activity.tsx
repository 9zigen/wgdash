import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeftIcon,
  ArrowRightLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleMinusIcon,
  PencilIcon,
  KeyRoundIcon,
  UserXIcon,
  NetworkIcon,
  CircleQuestionMarkIcon,
  QrCodeIcon,
  RadarIcon,
  RotateCwIcon,
  SearchIcon,
  ShieldCheckIcon,
  ShieldXIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  type LucideIcon,
} from "lucide-react"
import { toast } from "sonner"
import { useConfirm } from "@/components/confirm"
import { SwitchRow } from "@/components/field"
import { usePeerDialogs } from "@/components/peer-dialog"
import { lastSeen, peerState, seenText, StatusDot, toneText } from "@/components/peer-status"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  api,
  type AppState,
  type ConnEvent,
  type ConnLog,
  type MutationResult,
  type Peer,
  type Status,
  useApiMutation,
  useConnLog,
} from "@/lib/api"
import {
  isOnline,
  peerDown,
  actionable,
  attempts,
  DAY,
  detail,
  type Diagnose,
  type Filter,
  findProblems,
  hostOf,
  ignorable,
  isHarmless,
  makeDiagnose,
  plural,
  type Problem,
  type ProblemKind,
  REFUSAL,
  span,
  sum,
} from "@/lib/conn-problems"
import { ago } from "@/lib/format"
import { cn } from "@/lib/utils"

const FILTERS: Filter[] = ["all", "refused", "harmless", "moved"]
const FILTER_NAME: Record<Filter, string> = {
  all: "All events",
  refused: "Refused",
  harmless: "Harmless",
  moved: "New address",
}

/** Rows rendered at first and per "Show more": the log can hold thousands. */
const PAGE = 100

const KIND: Record<ConnEvent["kind"], { label: string; icon: LucideIcon; className: string }> = {
  connected: { label: "Connected", icon: CircleCheckIcon, className: "text-success-text" },
  roamed: { label: "New address", icon: ArrowRightLeftIcon, className: "text-foreground" },
  disconnected: { label: "Went quiet", icon: CircleMinusIcon, className: "text-muted-foreground" },
  rejected: { label: "Refused", icon: ShieldXIcon, className: "text-destructive-text" },
}

/** Traffic from a working tunnel, dropped for its source address: "dropped", as the cards say. */
const DROPPED = { ...KIND.rejected, label: "Dropped" }

/** A refusal that needs nothing doing: one word for it everywhere, as in the Harmless filter. */
const HARMLESS = { label: "Harmless", icon: ShieldCheckIcon, className: "text-muted-foreground" }

const clock = (ts: number) =>
  new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })

/** "Today, Dec 15", "Yesterday, Dec 14", or "Sat, Dec 12" (with the year once it is not this year). */
function dayLabel(ts: number) {
  const d = new Date(ts * 1000)
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const date = d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
  if (d.toDateString() === today.toDateString()) return `Today, ${date}`
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday, ${date}`
  return d.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: d.getFullYear() === today.getFullYear() ? undefined : "numeric",
  })
}

/**
 * Whether a row belongs in the view. A search that names one peer (peerId) also finds the refusals
 * the page attributes to it by address, so the list shows what its summary talks about.
 */
function matches(
  e: ConnEvent,
  filter: Filter,
  q: string,
  ctx: { netName: (id?: string) => string; diagnose: Diagnose; peerId?: string; since?: number },
) {
  if (ctx.since && e.at < ctx.since) return false
  const refusal = e.kind === "rejected"
  if (filter === "refused" && (!refusal || ignorable(e, ctx.diagnose))) return false
  if (filter === "harmless" && (!refusal || !ignorable(e, ctx.diagnose))) return false
  if (filter === "moved" && e.kind !== "roamed") return false
  if (!q) return true
  const v = ctx.peerId ? ctx.diagnose(e) : undefined
  if (v?.kind === "near" && v.peer.id === ctx.peerId) return true
  return [e.peer, e.endpoint, e.from, e.iface, ctx.netName(e.network_id)].join(" ").toLowerCase().includes(q)
}

/** A row: one event, or a finished session (Connected then Went quiet) folded into one line. */
type Item = { e: ConnEvent; start?: ConnEvent }

/**
 * Folds each "Went quiet" with the "Connected" that opened it, so routine comings and goings take
 * one row instead of two. Events are newest first; a peer still connected keeps its open row.
 */
function fold(events: ConnEvent[]): Item[] {
  const open = new Map<string, number>()
  const startOf = new Map<number, number>()
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (!e.peer_id) continue
    if (e.kind === "connected") open.set(e.peer_id, i)
    else if (e.kind === "disconnected") {
      const s = open.get(e.peer_id)
      if (s !== undefined) startOf.set(i, s)
      open.delete(e.peer_id)
    }
  }
  const used = new Set(startOf.values())
  const items: Item[] = []
  events.forEach((e, i) => {
    if (used.has(i)) return
    const s = startOf.get(i)
    items.push({ e, start: s === undefined ? undefined : events[s] })
  })
  return items
}

/** The view lives in the hash (#activity?f=refused&q=phone), so a reload or a link keeps it. */
type View = { filter: Filter; query: string; day: boolean }

function readView(): View {
  const p = new URLSearchParams(location.hash.split("?")[1] ?? "")
  const f = p.get("f") as Filter
  // the last day by default, like the line under the title; "all" widens it to the whole log
  return { filter: FILTERS.includes(f) ? f : "all", query: p.get("q") ?? "", day: !p.has("all") }
}

/** A new history entry for each deliberate change, so Back undoes it; typing replaces the entry. */
function writeView({ filter, query, day }: View, push: boolean): boolean {
  const p = new URLSearchParams()
  if (filter !== "all") p.set("f", filter)
  if (query) p.set("q", query)
  if (!day) p.set("all", "1")
  const tab = location.hash.slice(1).split("?")[0] || "activity"
  const s = p.toString()
  const url = `#${tab}${s ? `?${s}` : ""}`
  if (url === location.hash) return false
  if (push) history.pushState(null, "", url)
  else history.replaceState(history.state, "", url)
  return push
}

// ----------------------------------------------------------------------------- settings

/** Saves connection log options; a field left out stays as it is. */
function useSaveConnLog<V>(body: (v: V) => { log_refused?: boolean; limit?: number }) {
  const qc = useQueryClient()
  return useApiMutation((v: V) => api<MutationResult>("PUT", "/api/connlog", body(v)), {
    onSuccess: () => qc.invalidateQueries({ queryKey: ["connlog"] }),
  })
}

function RefusedSwitch({ log }: { log: ConnLog }) {
  const save = useSaveConnLog((on: boolean) => ({ log_refused: on }))
  const on = save.isPending ? !!save.variables : log.log_refused
  return (
    <SwitchRow
      title="Log refused handshakes"
      description="Also record the handshakes this server turns down: unknown keys, configs made for another server, scanners. This turns on WireGuard's kernel messages for refusals only."
    >
      <Switch
        checked={on}
        disabled={save.isPending}
        onCheckedChange={(v) =>
          save.mutate(v, {
            onSuccess: (r) => {
              if (!("apply_errors" in r && r.apply_errors.length))
                toast.success(v ? "Refused handshakes are now logged" : "Refusals are no longer logged")
            },
            onError: (e) => toast.error(e.message),
          })
        }
      />
    </SwitchRow>
  )
}

/** Keyed by the saved limit, so the field starts over from it after a save. */
function LimitRow({ log }: { log: ConnLog }) {
  const [value, setValue] = React.useState(String(log.limit))
  const save = useSaveConnLog((limit: number) => ({ limit }))
  const n = Number(value)
  const valid = Number.isInteger(n) && n >= log.limit_min && n <= log.limit_max
  const changed = value !== String(log.limit)
  const dropping = valid && n < log.events.length ? log.events.length - n : 0
  const id = React.useId()
  return (
    <form
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl bg-sunk p-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (!valid || !changed) return
        save.mutate(n, {
          onSuccess: () => toast.success(`The log now keeps ${n.toLocaleString()} events`),
          onError: (err) => toast.error(err.message),
        })
      }}
    >
      <div className="grid min-w-56 flex-1 gap-1">
        <label htmlFor={id} className="text-sm font-medium">
          Events to keep
        </label>
        <span id={`${id}-hint`} className="text-xs leading-relaxed text-muted-foreground">
          {log.events.length.toLocaleString()} of {log.limit.toLocaleString()} used. When the log is full, each new
          event overwrites the oldest. Between {log.limit_min.toLocaleString()} and {log.limit_max.toLocaleString()}.
          {dropping > 0 && (
            <span className="text-warning-text"> Saving deletes the {dropping.toLocaleString()} oldest now.</span>
          )}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          min={log.limit_min}
          max={log.limit_max}
          step={100}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-describedby={`${id}-hint`}
          aria-invalid={!valid}
          className="h-8 w-28 tabular-nums"
        />
        {/* always rendered, so the row does not shift when the value changes */}
        <Button type="submit" size="sm" disabled={!changed || !valid || save.isPending}>
          Save
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={!changed} onClick={() => setValue(String(log.limit))}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

// ----------------------------------------------------------------------------- open problems

const PROBLEM: Record<ProblemKind, { label: string; icon: LucideIcon }> = {
  "old-config": { label: "Old config", icon: KeyRoundIcon },
  "maybe-old-config": { label: "Possibly an old config", icon: KeyRoundIcon },
  deleted: { label: "Deleted peer still trying", icon: UserXIcon },
  source: { label: "Wrong source address", icon: NetworkIcon },
  quiet: { label: "Gone quiet", icon: CircleMinusIcon },
  client: { label: "Misconfigured client", icon: CircleQuestionMarkIcon },
  flapping: { label: "Address keeps changing", icon: ArrowRightLeftIcon },
}

/** "clears when Pixel phone connects.": the card's own line, to end a sentence that names it */
const clearsLater = (p: Problem) => p.clears.replace(/^Clears/, "clears")

/** The fix this page can do itself; the others are on the device, and the card says so. */
function FixButton({ problem }: { problem: Problem }) {
  const dialogs = usePeerDialogs()
  const { action, peer } = problem
  if (!peer || !action) return null
  const forPeer = <span className="sr-only"> for {peer.name}</span>
  return action === "config" ? (
    <Button
      size="sm"
      className="h-11 sm:h-8"
      onClick={() =>
        dialogs.showConfig(
          peer.id,
          `Replace the tunnel on ${peer.name} with this config: remove the old one first, or import over it. The “${PROBLEM[problem.kind].label}” card ${clearsLater(problem)}`,
        )
      }
    >
      <QrCodeIcon /> Show config{forPeer}
    </Button>
  ) : (
    <Button
      size="sm"
      className="h-11 sm:h-8"
      onClick={() =>
        dialogs.open({
          peer,
          lan: problem.from
            ? {
                why: `Its traffic came from ${problem.from}, which none of its addresses or networks cover. If that address is on a network behind ${peer.name}, add the network here. This server accepts that traffic as soon as you save; the device needs no change.`,
                suggest: problem.suggest,
                saved: `${peer.name} saved: this server now accepts traffic from that network. The “${PROBLEM[problem.kind].label}” card ${clearsLater(problem)}`,
              }
            : undefined,
        })
      }
    >
      <PencilIcon /> Edit peer{forPeer}
    </Button>
  )
}

/** "Today 11:58:40 PM", or "Tue, Dec 15 04:26:55 AM" further back */
function EvidenceRow({ e }: { e: ConnEvent }) {
  const k = isHarmless(e) ? HARMLESS : e.reason === "bad-source" ? DROPPED : KIND[e.kind]
  const n = attempts(e)
  const day = dayLabel(e.at)
  return (
    <li className="grid gap-x-3 sm:grid-cols-[auto_minmax(0,1fr)]">
      <time dateTime={new Date(e.at * 1000).toISOString()} className="text-muted-foreground tabular-nums">
        {/^(Today|Yesterday)/.test(day) ? day.split(",")[0] : day} {clock(e.at)}
      </time>
      <span className="[overflow-wrap:anywhere]">
        <span className={cn("font-medium", k.className)}>{k.label}</span>
        {n > 1 && ` · ${plural(n, isHarmless(e) ? "packet" : "attempt")}`}
        {e.endpoint && <span className="font-mono text-muted-foreground"> · {e.endpoint}</span>}
        {e.kind === "roamed" && e.from && <span className="text-muted-foreground"> (was {e.from})</span>}
        {e.reason === "bad-source" && e.from && <span className="text-muted-foreground"> (sent from {e.from})</span>}
      </span>
    </li>
  )
}

/** How many evidence rows a card shows before pointing at the log. */
const EVIDENCE_SHOWN = 5

function ProblemCard({ problem, onOpenLog }: { problem: Problem; onOpenLog: () => void }) {
  const [open, setOpen] = React.useState(false)
  // on a phone the cause folds away, so the fixes and the log are not screens down
  const [why, setWhy] = React.useState(false)
  const id = React.useId()
  const causeId = React.useId()
  const k = PROBLEM[problem.kind]
  const act = actionable(problem)
  const more = problem.events.length - EVIDENCE_SHOWN
  // one row says no more than the evidence line: go straight to the log instead
  const single = problem.events.length < 2
  const hedged = problem.kind === "maybe-old-config"
  return (
    <li className="grid gap-2 rounded-xl bg-raised p-3 text-sm">
      <div className="grid gap-x-4 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto]">
        <div className="grid min-w-0 gap-1">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
            <span
              className={cn(
                "inline-flex items-center gap-1 font-medium",
                act ? "text-destructive-text" : "text-warning-text",
              )}
            >
              <k.icon className="size-3.5 shrink-0" aria-hidden />
              {k.label}
              <span className="sr-only">:</span>
            </span>
            <span className="[overflow-wrap:anywhere] text-muted-foreground">{problem.title}</span>
          </p>
          <p className="font-medium text-pretty">{problem.fix}.</p>
          {/* a "possibly" card keeps its caveat in view: it is the point of the card */}
          {!hedged && (
            <button
              type="button"
              className="justify-self-start rounded-sm text-sm font-normal text-muted-foreground underline decoration-current/40 decoration-dotted underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:hidden"
              aria-expanded={why}
              aria-controls={causeId}
              onClick={() => setWhy((w) => !w)}
            >
              {why ? "Less" : "Why?"}
            </button>
          )}
          <p
            id={causeId}
            className={cn("leading-relaxed text-pretty text-muted-foreground", !why && !hedged && "max-sm:hidden")}
          >
            {problem.cause}
          </p>
          {problem.also && <p className="text-pretty">{problem.also}</p>}
          <p className="text-xs text-muted-foreground tabular-nums">
            {problem.evidence}.{single && ` ${problem.clears}`}
          </p>
        </div>
        <div className="flex flex-wrap items-start gap-2">
          <FixButton problem={problem} />
          {single ? (
            <Button size="sm" variant="outline" className="h-11 sm:h-8" onClick={onOpenLog}>
              Show in the log
              <span className="sr-only"> for {problem.title}</span>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="h-11 sm:h-8"
              aria-expanded={open}
              aria-controls={id}
              onClick={() => setOpen((o) => !o)}
            >
              Evidence
              <span className="sr-only"> for {problem.title}</span>
              <ChevronDownIcon className={cn("transition-transform", open && "rotate-180")} />
            </Button>
          )}
        </div>
      </div>
      {open && (
        <div id={id} className="grid gap-2 border-t border-foreground/10 pt-2 text-xs">
          <p className="text-muted-foreground">{problem.clears}</p>
          <ul className="grid gap-1">
            {problem.events.slice(0, EVIDENCE_SHOWN).map((e, i) => (
              <EvidenceRow key={`${e.at}-${i}`} e={e} />
            ))}
          </ul>
          <Button size="sm" variant="ghost" className="h-11 justify-self-start px-2 sm:h-8" onClick={onOpenLog}>
            {more > 0 ? `${more} more in the log` : "Open in the log"}
            <span className="sr-only"> for {problem.title}</span>
          </Button>
        </div>
      )}
    </li>
  )
}

/** How many open problems to show before "Show N more". */
const PROBLEMS_SHOWN = 5

function ProblemGroup({
  title,
  problems,
  onOpenLog,
  fold,
}: {
  title: string
  problems: Problem[]
  onOpenLog: (p: Problem) => void
  /** on a phone, start folded to its heading */
  fold?: boolean
}) {
  const [all, setAll] = React.useState(false)
  const [unfolded, setUnfolded] = React.useState(false)
  const id = React.useId()
  const listId = React.useId()
  if (!problems.length) return null
  const shown = all ? problems : problems.slice(0, PROBLEMS_SHOWN)
  const folded = fold && !unfolded
  return (
    <section aria-labelledby={id} className="grid gap-2 px-3 sm:px-6">
      <div className="flex items-center justify-between gap-2">
        <h3 id={id} className="text-sm font-semibold">
          {title} <span className="font-normal text-muted-foreground tabular-nums">{problems.length}</span>
        </h3>
        {fold && (
          <Button
            size="sm"
            variant="ghost"
            className="h-11 sm:hidden"
            aria-expanded={!folded}
            aria-controls={listId}
            onClick={() => setUnfolded((u) => !u)}
          >
            {folded ? "Show" : "Hide"}
            <ChevronDownIcon className={cn("transition-transform", !folded && "rotate-180")} />
          </Button>
        )}
      </div>
      <ul id={listId} className={cn("grid gap-2", folded && "max-sm:hidden")}>
        {shown.map((p) => (
          <ProblemCard key={p.key} problem={p} onOpenLog={() => onOpenLog(p)} />
        ))}
      </ul>
      {problems.length > shown.length && (
        <Button
          size="sm"
          variant="ghost"
          className={cn("h-11 justify-self-start sm:h-8", folded && "max-sm:hidden")}
          onClick={() => setAll(true)}
        >
          Show {problems.length - shown.length} more
        </Button>
      )}
    </section>
  )
}

/** The line under the title: what the last day held besides the problems. */
function StatusLine({ log, diagnose, onHarmless }: { log: ConnLog; diagnose: Diagnose; onHarmless: () => void }) {
  const since = Date.now() / 1000 - DAY
  const recent = log.events.filter((e) => e.at >= since)
  const harmless = sum(recent.filter((e) => e.kind === "rejected" && ignorable(e, diagnose)))
  const connects = recent.filter((e) => e.kind === "connected").length
  const moves = recent.filter((e) => e.kind === "roamed").length
  return (
    <p className="text-sm text-muted-foreground">
      Last 24 hours: {plural(connects, "new connection")}
      {moves > 0 && `, ${plural(moves, "address change")}`}
      {harmless > 0 && (
        <>
          {", "}
          <button
            type="button"
            className="-my-2 rounded-sm py-2 underline decoration-current/40 decoration-dotted underline-offset-4 outline-none hover:decoration-solid focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onHarmless}
          >
            {plural(harmless, "harmless refusal")}
          </button>
        </>
      )}
      {!log.log_refused && ", refused handshakes not logged"}
    </p>
  )
}

/**
 * Shown when the search names one peer: its state right now and the likeliest reason it is not
 * connecting. Refusals that name the peer come first, since they say exactly what is wrong; a
 * device with a wrong key shows up only as an unknown client, so those count next.
 */
function PeerSummary({
  peer,
  status,
  log,
  filter,
  diagnose,
  problem,
  onShowOwn,
  onShowUnknown,
}: {
  peer: Peer
  status?: Status
  log: ConnLog
  filter: Filter
  diagnose: Diagnose
  /** this peer's open problem, if it has one: the summary then says the same as its card */
  problem?: Problem
  /** the Refused view of this search, which includes refusals from the peer's address */
  onShowOwn: () => void
  onShowUnknown: () => void
}) {
  const dialogs = usePeerDialogs()
  const st = peerState(peer, status)
  const seen = seenText(peer, status)
  const on = st.tone === "on"
  // the whole kept log, like the list below it: a peer that last tried days ago still has an answer
  const now = Math.floor(Date.now() / 1000)
  const rejected = log.events.filter((e) => e.kind === "rejected")
  const harmless = sum(rejected.filter((e) => e.peer_id === peer.id && isHarmless(e)))
  const refused = rejected.filter((e) => !isHarmless(e))
  /** ", most recently 3d ago" (events are newest first) */
  const lastly = (evs: ConnEvent[]) => `, most recently ${ago(evs[0].at, now)}`
  const own = refused.filter((e) => e.peer_id === peer.id)
  const near = refused.filter((e) => {
    const v = diagnose(e)
    return v?.kind === "near" && v.peer.id === peer.id
  })
  // unknown clients only: not scans, and not refusals the page already puts on another peer
  const strangers = refused.filter(
    (e) => !e.peer_id && e.network_id === peer.network_id && diagnose(e)?.kind === "client",
  )
  const unknown = sum(strangers)
  const lead = on ? "Connected now" : "Not connected"

  let text: string
  /** the fix, when there is one: a line of its own above the explanation */
  let fix: string | undefined
  let action: React.ReactNode = null
  if (problem) {
    // the same fix as its card, so there is one answer and nothing to go and find
    // the state line above already says how long it has been down
    fix = `${problem.short ?? problem.fix}.`
    text = [problem.cause, problem.also, problem.clears].filter(Boolean).join(" ")
    action = <FixButton problem={problem} />
  } else if (own.length) {
    const last = own[0]
    const n = sum(own)
    const times =
      n === 1 ? `once, ${ago(last.at, now)}` : `${n === 2 ? "twice" : `${n.toLocaleString()} times`}${lastly(own)}`
    text =
      last.reason === "bad-source" && last.from
        ? `${lead}, but WireGuard dropped its traffic ${times}: it came from ${last.from}, which is not one of its allowed addresses. If that address is on a network behind this peer, add the subnet to the peer.`
        : `${lead}, but WireGuard refused it ${times}.${last.reason ? ` ${REFUSAL[last.reason]}.` : ""}`
    if (filter !== "refused")
      action = (
        <Button size="sm" variant="outline" className="h-11 sm:h-8" onClick={onShowOwn}>
          <ShieldXIcon /> Show its refusals
        </Button>
      )
  } else if (near.length) {
    const host = hostOf(near[0].endpoint)
    text = on
      ? `Connected now, but this server refused ${plural(sum(near), "handshake")} from its address (${host})${lastly(near)}: another device behind the same router, or a second copy of this config with an old key, is trying too.`
      : `Not connected, and this server refused ${plural(sum(near), "handshake")} from the address it uses (${host})${lastly(near)}: probably this device with an old key.`
    if (filter !== "refused")
      action = (
        <Button size="sm" variant="outline" className="h-11 sm:h-8" onClick={onShowOwn}>
          <ShieldXIcon /> Show them
        </Button>
      )
  } else if (on) {
    text = "Connected now. The events below show when it came and went."
  } else if (!log.log_refused) {
    text =
      "Not connected. If it is trying, a wrong key shows up only as a refused handshake: turn on “Log refused handshakes” under Log settings to see those."
  } else if (unknown > 0) {
    text = `Not connected, and this network refused ${plural(unknown, "attempt")} from clients that look misconfigured${lastly(strangers)}. If one of them is this device, its config has the wrong keys: re-import it.`
    action = (
      <Button size="sm" variant="outline" className="h-11 sm:h-8" onClick={onShowUnknown}>
        <ShieldXIcon /> Show all refusals
      </Button>
    )
  } else {
    text =
      "Not connected, and no refused handshakes in the log: the device is probably not reaching the server at all (wrong endpoint, port blocked, or offline)."
  }
  // an aside, so it stays out of the way of the answer, and out entirely when there is a problem
  const aside =
    harmless && !problem
      ? `WireGuard also dropped ${plural(harmless, "IPv6 link-local packet")} from it, which the device sends by itself. They are harmless; to stop them, turn off IPv6 on its WireGuard interface.`
      : ""
  // with a problem the state says how long it has been down and what is wrong, as the card does
  const lastAt = lastSeen(peer, status).at
  const state =
    problem && !on
      ? {
          text: `${lastAt ? `Not connected for ${span(now - lastAt)}` : "Not connected"} · ${PROBLEM[problem.kind].label}`,
          className: actionable(problem) ? "text-destructive-text" : "text-warning-text",
        }
      : undefined

  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-2 rounded-xl bg-raised p-3 text-sm">
      <div className="grid min-w-60 flex-1 gap-1">
        {/* on a phone the state goes under the name rather than squeezing it */}
        <span className="flex flex-wrap items-center gap-x-2 font-medium">
          <StatusDot tone={st.tone} />
          {peer.name}
          <span
            className={cn(
              "basis-full pl-[18px] font-normal sm:basis-auto sm:pl-0",
              state?.className ?? toneText[st.tone],
            )}
          >
            {state ? (
              state.text
            ) : (
              <>
                {st.label}
                {seen && <span className="text-muted-foreground"> · {seen}</span>}
              </>
            )}
          </span>
        </span>
        {fix && <span className="font-medium">{fix}</span>}
        <span className="text-xs leading-relaxed text-muted-foreground">{text}</span>
        {aside && <span className="text-xs leading-relaxed text-muted-foreground">{aside}</span>}
      </div>
      <div className="flex gap-2">
        {action}
        {/* a fix that is itself Edit peer needs no second button for it */}
        {problem?.action !== "edit" && (
          <Button size="sm" variant="ghost" className="h-11 sm:h-8" onClick={() => dialogs.open({ peer })}>
            <PencilIcon /> Edit peer
          </Button>
        )}
      </div>
    </div>
  )
}

// ----------------------------------------------------------------------------- rows

function EventRow({
  samePeer,
  item,
  state,
  diagnose,
  onSearch,
}: {
  item: Item
  state: AppState
  diagnose: Diagnose
  onSearch: (text: string) => void
  /** the search names this row's peer: a phone need not repeat it on every row */
  samePeer?: boolean
}) {
  const { e, start } = item
  const verdict = diagnose(e)
  const k = start
    ? // a finished session: it worked, so a muted check rather than the went-quiet sign
      { ...KIND.connected, label: `Was online ${span(e.at - start.at)}`, className: "text-muted-foreground" }
    : isHarmless(e)
      ? HARMLESS
      : verdict?.kind === "scan"
        ? { ...HARMLESS, icon: RadarIcon }
        : e.reason === "bad-source"
          ? DROPPED
          : KIND[e.kind]
  const peer = e.peer_id ? state.peers.find((p) => p.id === e.peer_id) : undefined
  const network = state.networks.length > 1 ? state.networks.find((n) => n.id === e.network_id) : undefined
  const n = attempts(e)
  const why = verdict?.text ?? detail(e)
  const endpoint = e.endpoint || start?.endpoint
  const time = (
    <time dateTime={new Date(e.at * 1000).toISOString()} title={ago(e.at, Math.floor(Date.now() / 1000))}>
      {clock(e.at)}
    </time>
  )
  // dotted underline: these filter the log, like the summary's links
  const searchButton =
    "relative block max-w-full truncate rounded-sm text-left underline decoration-current/30 decoration-dotted underline-offset-4 outline-none after:absolute after:-inset-2 after:content-[''] hover:decoration-solid focus-visible:ring-2 focus-visible:ring-ring"
  const only = <span className="sr-only"> (show only this)</span>
  const who = (
    <>
      {peer ? (
        <button type="button" className={cn(searchButton, "font-medium")} onClick={() => onSearch(peer.name)}>
          {peer.name}
          {only}
        </button>
      ) : e.peer ? (
        <span className="block truncate font-medium">
          {e.peer} <span className="font-normal text-muted-foreground">(deleted)</span>
        </span>
      ) : (
        <span className="block truncate text-muted-foreground">Unknown client</span>
      )}
      {verdict?.kind === "near" && (
        <button
          type="button"
          className={cn(searchButton, "text-xs text-muted-foreground")}
          onClick={() => onSearch(verdict.peer.name)}
        >
          at {verdict.peer.name}’s address
          {only}
        </button>
      )}
      {network && <span className="block truncate text-xs text-muted-foreground">{network.name}</span>}
    </>
  )
  return (
    <TableRow>
      <TableCell className="hidden pl-6 align-top whitespace-nowrap text-muted-foreground tabular-nums sm:table-cell">
        {time}
      </TableCell>
      <TableCell className="hidden align-top sm:table-cell sm:pl-2">{who}</TableCell>
      <TableCell className="pr-6 pl-6 align-top [overflow-wrap:anywhere] whitespace-normal sm:pr-2 sm:pl-2">
        {/* a phone has one column: the peer goes above what happened */}
        {!(samePeer && peer) && <div className="mb-1 sm:hidden">{who}</div>}
        <span className={cn("inline-flex flex-wrap items-center gap-x-1.5 font-medium", k.className)}>
          <k.icon className="size-4 shrink-0" aria-hidden />
          {k.label}
          {start && (
            <span className="hidden text-xs font-normal tabular-nums sm:inline">
              from <time dateTime={new Date(start.at * 1000).toISOString()}>{clock(start.at)}</time>
            </span>
          )}
          {n > 1 && (
            <span className="rounded-md bg-chip px-1.5 text-xs font-medium text-foreground tabular-nums">
              {n.toLocaleString()} {isHarmless(e) ? "packets" : "attempts"}
            </span>
          )}
        </span>
        {why && <span className="block text-xs leading-relaxed text-muted-foreground">{why}</span>}
        {/* on a phone the time and address columns fold into this line */}
        <span className="block text-xs text-muted-foreground sm:hidden">
          <span className="tabular-nums">
            {start && `${clock(start.at)}–`}
            {time}
          </span>
          {endpoint && " · "}
          {endpoint &&
            (peer ? (
              <span className="font-mono">{endpoint}</span>
            ) : (
              <button
                type="button"
                className={cn(searchButton, "inline font-mono")}
                onClick={() => onSearch(hostOf(endpoint))}
              >
                {endpoint}
                {only}
              </button>
            ))}
        </span>
      </TableCell>
      <TableCell className="hidden truncate pr-6 align-top font-mono text-xs sm:table-cell">
        {!endpoint ? (
          "–"
        ) : peer ? (
          endpoint
        ) : (
          // an unknown client's address is all there is to follow it by
          <button type="button" className={searchButton} onClick={() => onSearch(hostOf(endpoint))}>
            {endpoint}
            {only}
          </button>
        )}
      </TableCell>
    </TableRow>
  )
}

// ----------------------------------------------------------------------------- page

export function ActivityPage({ state, status }: { state: AppState; status?: Status }) {
  const log = useConnLog()
  const confirm = useConfirm()
  const qc = useQueryClient()
  const [view, setViewState] = React.useState(readView)
  const { filter, query, day } = view
  const [back, setBack] = React.useState<View | null>(null)
  const backButton = React.useRef<HTMLButtonElement>(null)
  const filters = React.useRef<HTMLDivElement>(null)
  // narrowing the log removes the button that did it: keep the keyboard on the way back
  React.useEffect(() => {
    if (back) backButton.current?.focus()
  }, [back])
  const [shown, setShown] = React.useState(PAGE)
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const logHeading = React.useRef<HTMLHeadingElement>(null)
  /** what had the keyboard when the log was narrowed, for Back to return to */
  const drillFrom = React.useRef<HTMLElement | null>(null)
  // Back, Forward and an edited address change the hash: show what it says
  React.useEffect(() => {
    // Back fires popstate and then hashchange: decide focus once, so the second cannot undo it
    let focusing = false
    const sync = () => {
      if (location.hash.slice(1).split("?")[0] !== "activity") return
      setViewState(readView())
      setShown(PAGE)
      setBack(null)
      if (focusing) return
      // back where the drill-down started, if that is still there; else on the chosen filter
      const from = drillFrom.current
      drillFrom.current = null
      if (!from && document.activeElement !== document.body && document.activeElement?.isConnected) return
      focusing = true
      requestAnimationFrame(() => {
        focusing = false
        const el = from?.isConnected ? from : filters.current?.querySelector<HTMLElement>("[data-state=on]")
        if (!el) return
        el.focus({ preventScroll: true })
        // the sticky header would hide something scrolled only just into view
        const r = el.getBoundingClientRect()
        const header = document.querySelector("header")?.getBoundingClientRect().bottom ?? 0
        if (r.top < header + 8 || r.bottom > window.innerHeight) el.scrollIntoView({ block: "center" })
      })
    }
    window.addEventListener("popstate", sync)
    window.addEventListener("hashchange", sync)
    return () => {
      window.removeEventListener("popstate", sync)
      window.removeEventListener("hashchange", sync)
    }
  }, [])
  const clear = useApiMutation(() => api<{ ok: boolean }>("DELETE", "/api/connlog"), {
    success: "Connection log cleared",
    onSuccess: () => qc.invalidateQueries({ queryKey: ["connlog"] }),
  })

  if (!log.data)
    return log.error ? (
      <Alert variant="destructive">
        <AlertDescription className="flex flex-wrap items-center gap-3">
          Could not load the connection log: {log.error.message}
          <Button size="sm" variant="outline" onClick={() => log.refetch()}>
            <RotateCwIcon /> Try again
          </Button>
        </AlertDescription>
      </Alert>
    ) : (
      <p className="text-sm text-muted-foreground">Loading the connection log…</p>
    )

  const data = log.data
  const diagnose = makeDiagnose(data, state, status)
  const problems = findProblems(data, state, status, diagnose)
  // a peer that cannot connect is what the admin asks about first: its cards lead each group
  const down = (p: Problem) => peerDown(p, status)
  const first = (list: Problem[]) => [...list.filter(down), ...list.filter((p) => !down(p))]
  const acting = first(problems.filter(actionable))
  const watching = first(problems.filter((p) => !actionable(p)))
  const downPeers = new Set(problems.filter(down).map((p) => p.peer!.id)).size
  // the rest of the headline counts the cards that are not about a down peer
  const toFix = acting.filter((p) => !down(p)).length
  const toWatch = watching.filter((p) => !down(p)).length
  const headline =
    [
      downPeers && `${plural(downPeers, "peer")} down`,
      // with nothing down, say so before the watch list, which needs nothing doing
      toFix ? `${toFix} to fix` : !downPeers && toWatch && "Nothing to fix",
      toWatch && `${toWatch} to watch`,
    ]
      .filter(Boolean)
      .join(" · ") || "No open problems"
  const netName = (id?: string) => state.networks.find((n) => n.id === id)?.name ?? ""
  const q = query.trim().toLowerCase()
  const named = q ? state.peers.filter((p) => p.name.toLowerCase().includes(q)) : []
  const ctx = {
    netName,
    diagnose,
    peerId: named.length === 1 ? named[0].id : undefined,
    since: day ? Math.floor(Date.now() / 1000) - DAY : undefined,
  }
  const count = (f: Filter) => data.events.filter((e) => matches(e, f, q, ctx))
  const events = count(filter)
  const items = filter === "all" ? fold(events) : events.map((e) => ({ e }))
  const visible = items.slice(0, shown)
  // attempts, the unit the cards and the line under the title count in
  const refusedRows = count("refused")
  const refusedN = sum(refusedRows)
  const harmlessN = sum(count("harmless"))
  const movedN = count("moved").length
  const span24 = day ? "in the last 24 hours" : "in the whole log"
  const refusedRecently = refusedRows.some((e) => e.at >= Date.now() / 1000 - DAY)
  const filtered = filter !== "all" || q !== ""
  /** typing replaces the history entry; anything else adds one, so Back undoes it */
  const setView = (f: Filter, text = query, opts: { typing?: boolean; day?: boolean } = {}) => {
    const next = { filter: f, query: text, day: opts.day ?? day }
    setViewState(next)
    writeView(next, !opts.typing)
    setShown(PAGE)
    // a new view of its own: Back no longer returns to where an earlier drill-down began
    drillFrom.current = null
    setBack(null)
  }
  /** a search that names exactly one peer: its summary and its whole history belong together */
  const namesOnePeer = (text: string) => {
    const t = text.trim().toLowerCase()
    return !!t && state.peers.filter((p) => p.name.toLowerCase().includes(t)).length === 1
  }
  /** narrowing from a row or a summary: offer the way back, and bring the summary into view */
  const drill = (f: Filter, text: string, opts: { day?: boolean } = {}) => {
    const next = { filter: f, query: text, day: opts.day ?? (namesOnePeer(text) ? false : day) }
    // say so when the narrowing also widens the time range, which changes the counts
    if (day && !next.day)
      toast("Showing the whole log", { description: "What this shows goes back further than 24 hours." })
    drillFrom.current = document.activeElement as HTMLElement | null
    setViewState(next)
    setShown(PAGE)
    // the way back is the history entry this adds, so the chip and the browser's Back agree
    setBack(writeView(next, true) ? view : null)
    // the result is the log: bring its heading into view unless it already is
    const top = logHeading.current?.getBoundingClientRect().top ?? 0
    if (top < 0 || top > window.innerHeight * 0.6) logHeading.current?.scrollIntoView({ block: "start" })
  }
  const updated = Math.floor(log.dataUpdatedAt / 1000)
  /** the peer summary below says the same as this card, with its fix: show it once */
  const notSummarised = (p: Problem) => !(ctx.peerId && p.peer?.id === ctx.peerId)
  const nowSec = Math.floor(Date.now() / 1000)
  const control = "h-11 sm:h-8"
  // the chosen filter is a solid fill, so it reads at a glance against the panel in both themes
  const option = cn(
    control,
    "flex-none px-3 max-sm:rounded-md max-sm:border-l data-[state=on]:bg-foreground data-[state=on]:text-background dark:data-[state=on]:bg-foreground data-[state=on]:hover:bg-foreground/90 data-[state=on]:hover:text-background data-[state=on]:[&_.count]:text-background/75",
  )

  return (
    <Card tone="stone" className="gap-0 pb-0">
      <CardHeader className="grid gap-1.5 pb-4">
        <CardTitle className={cn((downPeers || acting.length) && "text-destructive-text")}>{headline}</CardTitle>
        <StatusLine log={data} diagnose={diagnose} onHarmless={() => drill("harmless", "", { day: true })} />
      </CardHeader>
      <CardContent className="grid grid-cols-[minmax(0,1fr)] gap-3 px-0 sm:px-0">
        {[
          { title: "Needs action", problems: acting.filter(notSummarised) },
          // the watch list waits on a phone, where the screen is short; the fixes come first
          {
            title: "Worth knowing",
            problems: watching.filter(notSummarised),
            fold: acting.length > 0 && !watching.some((p) => p.peer && !isOnline(p.peer, status)),
          },
        ].map((g) => (
          <ProblemGroup
            key={g.title}
            {...g}
            // the whole log when the card rests on anything older than the last day
            onOpenLog={(p) => drill(p.filter, p.search, { day: p.events.every((e) => e.at >= nowSec - DAY) })}
          />
        ))}
        <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-6 pt-3">
          <div className="grid min-w-60 flex-1 gap-1">
            <h3 ref={logHeading} className="scroll-mt-[calc(var(--app-header,0px)+1rem)] leading-none font-semibold">
              Connection log
            </h3>
            <p className="text-xs text-muted-foreground">
              {/* the settings recap is under Log settings too; a phone keeps only the freshness */}
              <span className="hidden sm:inline">
                Checked every 10 seconds. Keeps the newest {data.limit.toLocaleString()} events.{" "}
                {data.log_refused ? "Refused handshakes are logged." : "Refused handshakes are not logged."}{" "}
              </span>
              {log.isError ? (
                <span className="text-warning-text">
                  Could not refresh: {log.error?.message}. Showing the log from{" "}
                  {ago(updated, Math.floor(Date.now() / 1000))}.
                </span>
              ) : (
                <span className="whitespace-nowrap tabular-nums">
                  Updated {ago(updated, Math.floor(Date.now() / 1000))}.
                </span>
              )}
            </p>
          </div>
          <div className="flex gap-2">
            <Button
              variant="ghost"
              className="h-11 sm:h-9"
              aria-expanded={settingsOpen}
              aria-controls="connlog-settings"
              onClick={() => setSettingsOpen((o) => !o)}
            >
              <SlidersHorizontalIcon /> Log settings
              <ChevronDownIcon className={cn("transition-transform", settingsOpen && "rotate-180")} />
            </Button>
            <Button
              variant="ghost"
              className="h-11 text-muted-foreground sm:h-9"
              disabled={clear.isPending || data.events.length === 0}
              onClick={async () => {
                if (
                  await confirm({
                    title: "Clear the connection log?",
                    description: "Every recorded event is deleted. New events keep being recorded.",
                    confirm: "Clear log",
                    destructive: true,
                  })
                )
                  clear.mutate(undefined, { onError: (e) => toast.error(e.message) })
              }}
            >
              <Trash2Icon /> Clear
            </Button>
          </div>
        </div>
        {settingsOpen && (
          <div id="connlog-settings" className="grid gap-3 px-6 pb-1">
            <RefusedSwitch log={data} />
            <LimitRow key={data.limit} log={data} />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 px-6">
          <ToggleGroup
            ref={filters}
            type="single"
            variant="outline"
            size="sm"
            value={filter}
            onValueChange={(v) => v && setView(v as Filter)}
            aria-label="Show"
            // four filters are wider than a phone: two rows of separate buttons there, one joined row above
            className="grid w-full grid-cols-2 gap-1.5 shadow-none sm:flex sm:w-fit sm:gap-0 sm:shadow-xs"
          >
            <ToggleGroupItem value="all" className={option}>
              All
            </ToggleGroupItem>
            <ToggleGroupItem
              value="refused"
              className={option}
              aria-label={`Refused, ${plural(refusedN, "attempt")} ${span24}${!day && refusedRecently ? ", some in the last 24 hours" : ""}`}
            >
              Refused
              {refusedRecently && <span aria-hidden className="size-1.5 rounded-full bg-destructive" />}
              {refusedN > 0 && (
                <span className="count text-muted-foreground tabular-nums">{refusedN.toLocaleString()}</span>
              )}
            </ToggleGroupItem>
            <ToggleGroupItem
              value="harmless"
              className={option}
              aria-label={`Harmless, ${plural(harmlessN, "attempt")} ${span24}`}
            >
              Harmless
              {harmlessN > 0 && (
                <span className="count text-muted-foreground tabular-nums">{harmlessN.toLocaleString()}</span>
              )}
            </ToggleGroupItem>
            <ToggleGroupItem
              value="moved"
              className={option}
              aria-label={`New address, ${plural(movedN, "change")} ${span24}`}
            >
              New address
              {movedN > 0 && <span className="count text-muted-foreground tabular-nums">{movedN}</span>}
            </ToggleGroupItem>
          </ToggleGroup>
          {back && (
            <Button ref={backButton} size="sm" variant="ghost" className={control} onClick={() => history.back()}>
              <ArrowLeftIcon />{" "}
              {back.query
                ? `Back to “${back.query}”`
                : back.filter === "all"
                  ? "Back to all events"
                  : `Back to ${FILTER_NAME[back.filter]}`}
            </Button>
          )}
          {/* the window for the rows and the counts, the same as the line under the title */}
          <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  variant="outline"
                  className={cn(control, "shrink-0")}
                  aria-label={`Time span: ${day ? "last 24 hours" : "whole log"}`}
                >
                  {day ? "24 hours" : "Whole log"}
                  <ChevronDownIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {[
                  { on: true, label: "Last 24 hours" },
                  { on: false, label: "Whole log" },
                ].map((o) => (
                  <DropdownMenuItem key={o.label} onSelect={() => setView(filter, query, { day: o.on })}>
                    <CheckIcon className={cn(day !== o.on && "invisible")} aria-hidden />
                    {o.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <div className="relative w-full sm:w-64">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                value={query}
                onChange={(e) =>
                  setView(filter, e.target.value, { typing: true, day: namesOnePeer(e.target.value) ? false : day })
                }
                placeholder="Peer, network or address"
                aria-label="Filter by peer, network or address"
                className={cn(control, "pl-8")}
              />
            </div>
          </div>
        </div>
        {named.length === 1 && (
          <div className="px-3 sm:px-6">
            <PeerSummary
              peer={named[0]}
              status={status}
              log={data}
              filter={filter}
              diagnose={diagnose}
              problem={problems.find((p) => p.peer?.id === named[0].id)}
              onShowOwn={() => drill("refused", query, { day: false })}
              onShowUnknown={() => drill("refused", "", { day: false })}
            />
          </div>
        )}
        <p className="sr-only" aria-live="polite">
          {filtered
            ? `${FILTER_NAME[filter]}${q ? ` matching “${query.trim()}”` : ""}${day ? ", last 24 hours" : ", whole log"}: ${plural(items.length, "row")}`
            : ""}
        </p>
        {items.length === 0 ? (
          <div className="grid justify-items-center gap-3 px-6 pt-4 pb-10 text-center text-sm text-muted-foreground">
            {data.events.length === 0
              ? "Nothing recorded yet. Events appear here as peers connect and go quiet."
              : filter === "refused" && !data.log_refused
                ? "No refusals recorded. Turn on “Log refused handshakes” under Log settings to record them."
                : day
                  ? filtered
                    ? "Nothing matches in the last 24 hours."
                    : "Nothing happened in the last 24 hours."
                  : "No events match."}
            {data.events.length > 0 && (
              <div className="flex flex-wrap justify-center gap-2">
                {day && (
                  <Button size="sm" variant="outline" onClick={() => setView(filter, query, { day: false })}>
                    {filtered ? "Search the whole log" : "Show the whole log"}
                  </Button>
                )}
                {filtered && (
                  <Button size="sm" variant="ghost" onClick={() => setView("all", "")}>
                    Show all events
                  </Button>
                )}
              </div>
            )}
          </div>
        ) : (
          <>
            {/* a plain table rather than ui/table: its scroll wrapper would stop the headings sticking.
                Fixed columns stop the table jumping as filters change; on a phone the hidden Time and
                Address columns would still take their width, so it is automatic there. */}
            <table className="w-full caption-bottom text-sm sm:table-fixed">
              <caption className="sr-only">Connection log, newest first, grouped by day</caption>
              {/* no row border: a translucent line under sticky headings lets rows show through */}
              <TableHeader className="hidden sm:table-header-group [&_tr]:border-b-0">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="sticky top-[var(--app-header,0px)] z-10 hidden w-28 bg-tint-stone pl-6 sm:table-cell">
                    Time
                  </TableHead>
                  <TableHead className="sticky top-[var(--app-header,0px)] z-10 hidden w-48 bg-tint-stone pl-2 sm:table-cell">
                    Peer
                  </TableHead>
                  <TableHead className="sticky top-[var(--app-header,0px)] z-10 bg-tint-stone pl-6 sm:pl-2 lg:w-[46%]">
                    Event
                  </TableHead>
                  <TableHead className="sticky top-[var(--app-header,0px)] z-10 hidden bg-tint-stone pr-6 sm:table-cell sm:w-56 lg:w-auto">
                    Address
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((item, i) => {
                  const day = dayLabel(item.e.at)
                  const newDay = i === 0 || dayLabel(visible[i - 1].e.at) !== day
                  return (
                    <React.Fragment key={`${item.e.at}-${item.e.kind}-${item.e.peer_id ?? item.e.endpoint}-${i}`}>
                      {newDay && (
                        <TableRow className="hover:bg-transparent">
                          <TableHead
                            colSpan={4}
                            scope="colgroup"
                            className="sticky top-[var(--app-header,0px)] z-10 h-8 bg-tint-stone pl-6 text-xs font-semibold text-foreground/80 shadow-[inset_0_0_0_100vmax_var(--color-sunk)] sm:top-[calc(var(--app-header,0px)+2.5rem)]"
                          >
                            {day}
                          </TableHead>
                        </TableRow>
                      )}
                      <EventRow
                        item={item}
                        state={state}
                        diagnose={diagnose}
                        onSearch={(text) => drill(filter, text)}
                        samePeer={!!ctx.peerId && item.e.peer_id === ctx.peerId}
                      />
                    </React.Fragment>
                  )
                })}
              </TableBody>
            </table>
            {items.length > shown && (
              <div className="flex items-center justify-center gap-3 px-6 py-4 text-sm text-muted-foreground">
                Showing {shown.toLocaleString()} of {items.length.toLocaleString()}
                <Button variant="outline" size="sm" onClick={() => setShown((n) => n + PAGE)}>
                  Show {Math.min(PAGE, items.length - shown)} more
                </Button>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}
