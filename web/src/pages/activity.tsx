import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeftIcon,
  ArrowRightLeftIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleMinusIcon,
  PencilIcon,
  RotateCwIcon,
  SearchIcon,
  ShieldXIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  type LucideIcon,
} from "lucide-react"
import { toast } from "sonner"
import { useConfirm } from "@/components/confirm"
import { SwitchRow } from "@/components/field"
import { usePeerDialogs } from "@/components/peer-dialog"
import { peerState, seenText, StatusDot, toneText } from "@/components/peer-status"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  api,
  type AppState,
  type ConnEvent,
  type ConnLog,
  type ConnRefusal,
  type MutationResult,
  type Peer,
  type Status,
  useApiMutation,
  useConnLog,
} from "@/lib/api"
import { ago } from "@/lib/format"
import { cn } from "@/lib/utils"

/** "moved" is a peer's address changing while connected. */
type Filter = "all" | "refused" | "moved"
const FILTERS: Filter[] = ["all", "refused", "moved"]

/** Rows rendered at first and per "Show more": the log can hold thousands. */
const PAGE = 100
const DAY = 86400

const KIND: Record<ConnEvent["kind"], { label: string; icon: LucideIcon; className: string }> = {
  connected: { label: "Connected", icon: CircleCheckIcon, className: "text-success-text" },
  roamed: { label: "New address", icon: ArrowRightLeftIcon, className: "text-foreground" },
  disconnected: { label: "Went quiet", icon: CircleMinusIcon, className: "text-muted-foreground" },
  rejected: { label: "Refused", icon: ShieldXIcon, className: "text-destructive-text" },
}

/** What each kernel refusal usually means, in the words someone fixing it needs. */
const REFUSAL: Record<ConnRefusal, string> = {
  "unknown-key": "Its key is not a peer of this network: a removed peer, or a config made for another server",
  "bad-mac": "Made for a different server key, or not a WireGuard client at all (a scanner)",
  "bad-source": "A peer sent traffic from an address it is not allowed to use",
  "bad-response": "A handshake reply that matches nothing this server sent",
}

const attempts = (e: ConnEvent) => e.count ?? 1
const sum = (evs: ConnEvent[]) => evs.reduce((n, e) => n + attempts(e), 0)
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`
const hostOf = (endpoint?: string) => (endpoint ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "")

/**
 * A packet from a link-local or multicast IPv6 address is the device's own housekeeping (router and
 * neighbour discovery) sent over the tunnel. WireGuard drops it as coming from an address the peer
 * may not use, but no allowed address could or should let it through, so it is not a problem.
 */
const LOCAL_SOURCE = /^(fe[89ab][0-9a-f]|ff[0-9a-f]{2}):/i
const isHarmless = (e: ConnEvent) =>
  e.kind === "rejected" && e.reason === "bad-source" && LOCAL_SOURCE.test(e.from ?? "")

const clock = (ts: number) =>
  new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })

/** "45 min", "2 h 5 min", "3 d 4 h". */
function span(sec: number) {
  const m = Math.round(sec / 60)
  if (m < 1) return "under a minute"
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
  return h % 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${Math.floor(h / 24)} d`
}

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

/** The second line of a row. Routine events need none, which keeps them to one line. */
function detail(e: ConnEvent): string {
  switch (e.kind) {
    case "roamed":
      return e.from ? `Was ${e.from}` : ""
    case "rejected":
      if (isHarmless(e)) return `Sent from ${e.from}: IPv6 housekeeping the device sends by itself. Harmless.`
      if (e.reason === "bad-source" && e.from) return `Sent from ${e.from}, which is not its address`
      return e.reason ? REFUSAL[e.reason] : "Refused by WireGuard"
    default:
      return ""
  }
}

function matches(e: ConnEvent, filter: Filter, q: string, netName: (id?: string) => string) {
  if (filter === "refused" && e.kind !== "rejected") return false
  if (filter === "moved" && e.kind !== "roamed") return false
  if (!q) return true
  return [e.peer, e.endpoint, e.from, e.iface, netName(e.network_id)].join(" ").toLowerCase().includes(q)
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
function readView(): { filter: Filter; query: string } {
  const p = new URLSearchParams(location.hash.split("?")[1] ?? "")
  const f = p.get("f") as Filter
  return { filter: FILTERS.includes(f) ? f : "all", query: p.get("q") ?? "" }
}

function writeView(filter: Filter, query: string) {
  const p = new URLSearchParams()
  if (filter !== "all") p.set("f", filter)
  if (query) p.set("q", query)
  const tab = location.hash.slice(1).split("?")[0] || "activity"
  const s = p.toString()
  history.replaceState(history.state, "", `#${tab}${s ? `?${s}` : ""}`)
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

// ----------------------------------------------------------------------------- summaries

/** What the last 24 hours held, with the parts worth a look as links to their filter. */
function Digest({ log, onFilter }: { log: ConnLog; onFilter: (f: Filter) => void }) {
  const since = Date.now() / 1000 - DAY
  const recent = log.events.filter((e) => e.at >= since)
  const refused = recent.filter((e) => e.kind === "rejected" && !isHarmless(e))
  const sources = new Set(refused.map((e) => e.peer_id ?? hostOf(e.endpoint))).size
  const moved = recent.filter((e) => e.kind === "roamed").length
  const connects = recent.filter((e) => e.kind === "connected").length
  const link = "font-medium underline decoration-current/40 underline-offset-4 hover:decoration-current"
  const parts: React.ReactNode[] = []
  if (refused.length)
    parts.push(
      <button key="r" type="button" className={cn(link, "text-destructive-text")} onClick={() => onFilter("refused")}>
        {plural(sum(refused), "refused handshake")} from {plural(sources, "source")}
      </button>,
    )
  else parts.push(<span key="r">{log.log_refused ? "nothing refused" : "refusals not logged"}</span>)
  if (moved)
    parts.push(
      <button key="m" type="button" className={link} onClick={() => onFilter("moved")}>
        {plural(moved, "address change")}
      </button>,
    )
  parts.push(<span key="c">{plural(connects, "connection")}</span>)
  return (
    <p className="text-sm text-foreground">
      <span className="text-muted-foreground">Last 24 hours: </span>
      {parts.map((p, i) => (
        <React.Fragment key={i}>
          {i > 0 && <span className="text-muted-foreground"> · </span>}
          {p}
        </React.Fragment>
      ))}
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
  onShowOwn,
  onShowUnknown,
}: {
  peer: Peer
  status?: Status
  log: ConnLog
  filter: Filter
  onShowOwn: () => void
  onShowUnknown: () => void
}) {
  const dialogs = usePeerDialogs()
  const st = peerState(peer, status)
  const seen = seenText(peer, status)
  const on = st.tone === "on"
  const since = Date.now() / 1000 - DAY
  const recent = log.events.filter((e) => e.kind === "rejected" && e.at >= since)
  const harmless = sum(recent.filter((e) => e.peer_id === peer.id && isHarmless(e)))
  const refused = recent.filter((e) => !isHarmless(e))
  const own = refused.filter((e) => e.peer_id === peer.id)
  const unknown = sum(refused.filter((e) => !e.peer_id && e.network_id === peer.network_id))
  const lead = on ? "Connected now" : "Not connected"

  let text: string
  let action: React.ReactNode = null
  if (own.length) {
    const last = own[0]
    const n = sum(own)
    const times = n === 1 ? "once" : n === 2 ? "twice" : `${n.toLocaleString()} times`
    text =
      last.reason === "bad-source" && last.from
        ? `${lead}, but in the last 24 hours WireGuard dropped its traffic ${times}: it came from ${last.from}, which is not one of its allowed addresses. If that address is on a network behind this peer, add the subnet to the peer.`
        : `${lead}, but in the last 24 hours WireGuard refused it ${times}.${last.reason ? ` ${REFUSAL[last.reason]}.` : ""}`
    if (filter !== "refused")
      action = (
        <Button size="sm" variant="outline" onClick={onShowOwn}>
          <ShieldXIcon /> Show its refusals
        </Button>
      )
  } else if (on) {
    text = "Connected now. The events below show when it came and went."
  } else if (!log.log_refused) {
    text =
      "Not connected. If it is trying, a wrong key shows up only as a refused handshake: turn on “Log refused handshakes” under Log settings to see those."
  } else if (unknown > 0) {
    text = `Not connected, and this network refused ${plural(unknown, "attempt")} from unknown clients in the last 24 hours. If one of them is this device, its config has the wrong keys: re-import it.`
    action = (
      <Button size="sm" variant="outline" onClick={onShowUnknown}>
        <ShieldXIcon /> Show all refusals
      </Button>
    )
  } else {
    text =
      "Not connected, and no refused handshakes in the last 24 hours: the device is probably not reaching the server at all (wrong endpoint, port blocked, or offline)."
  }
  if (harmless)
    text += ` WireGuard also dropped ${plural(harmless, "IPv6 link-local packet")} from it, which the device sends by itself. They are harmless; to stop them, turn off IPv6 on its WireGuard interface.`

  return (
    <div role="status" className="flex flex-wrap items-start gap-x-4 gap-y-2 rounded-xl bg-raised p-3 text-sm">
      <div className="grid min-w-60 flex-1 gap-1">
        <span className="flex items-center gap-2 font-medium">
          <StatusDot tone={st.tone} />
          {peer.name}
          <span className={cn("font-normal", toneText[st.tone])}>
            {st.label}
            {seen && <span className="text-muted-foreground"> · {seen}</span>}
          </span>
        </span>
        <span className="text-xs leading-relaxed text-muted-foreground">{text}</span>
      </div>
      <div className="flex gap-2">
        {action}
        <Button size="sm" variant="ghost" onClick={() => dialogs.open({ peer })}>
          <PencilIcon /> Edit peer
        </Button>
      </div>
    </div>
  )
}

// ----------------------------------------------------------------------------- rows

function EventRow({ item, state, onSearch }: { item: Item; state: AppState; onSearch: (text: string) => void }) {
  const { e, start } = item
  const k = start
    ? { ...KIND.disconnected, label: `Online ${span(e.at - start.at)}` }
    : isHarmless(e)
      ? { ...KIND.disconnected, label: "Dropped" }
      : KIND[e.kind]
  const peer = e.peer_id ? state.peers.find((p) => p.id === e.peer_id) : undefined
  const network = state.networks.length > 1 ? state.networks.find((n) => n.id === e.network_id) : undefined
  const n = attempts(e)
  const why = detail(e)
  const endpoint = e.endpoint || start?.endpoint
  const time = (
    <time dateTime={new Date(e.at * 1000).toISOString()} title={ago(e.at, Math.floor(Date.now() / 1000))}>
      {clock(e.at)}
    </time>
  )
  const searchButton =
    "relative block max-w-full truncate rounded-sm text-left outline-none after:absolute after:-inset-2 after:content-[''] hover:underline focus-visible:ring-2 focus-visible:ring-ring"
  return (
    <TableRow>
      <TableCell className="hidden pl-6 align-top whitespace-nowrap text-muted-foreground tabular-nums sm:table-cell">
        {time}
      </TableCell>
      <TableCell className="pl-6 align-top sm:pl-2">
        {peer ? (
          <button
            type="button"
            className={cn(searchButton, "font-medium")}
            aria-label={`Show only ${peer.name}`}
            onClick={() => onSearch(peer.name)}
          >
            {peer.name}
          </button>
        ) : e.peer ? (
          <span className="block truncate font-medium">
            {e.peer} <span className="font-normal text-muted-foreground">(deleted)</span>
          </span>
        ) : (
          <span className="block truncate text-muted-foreground">Unknown client</span>
        )}
        {network && <span className="block truncate text-xs text-muted-foreground">{network.name}</span>}
      </TableCell>
      <TableCell className="pr-6 align-top whitespace-normal sm:pr-2">
        <span className={cn("inline-flex flex-wrap items-center gap-x-1.5 font-medium", k.className)}>
          <k.icon className="size-4 shrink-0" aria-hidden />
          {k.label}
          {start && (
            <span className="text-xs font-normal tabular-nums">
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
          <span className="tabular-nums">{time}</span>
          {endpoint && <span className="font-mono"> · {endpoint}</span>}
        </span>
      </TableCell>
      <TableCell className="hidden truncate pr-6 align-top font-mono text-xs sm:table-cell">
        {!endpoint ? (
          "–"
        ) : peer ? (
          endpoint
        ) : (
          // an unknown client's address is all there is to follow it by
          <button
            type="button"
            className={searchButton}
            aria-label={`Show only ${hostOf(endpoint)}`}
            onClick={() => onSearch(hostOf(endpoint))}
          >
            {endpoint}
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
  const { filter, query } = view
  const [back, setBack] = React.useState<{ filter: Filter; query: string } | null>(null)
  const [shown, setShown] = React.useState(PAGE)
  const [settingsOpen, setSettingsOpen] = React.useState(false)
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
  const netName = (id?: string) => state.networks.find((n) => n.id === id)?.name ?? ""
  const q = query.trim().toLowerCase()
  const count = (f: Filter) => data.events.filter((e) => matches(e, f, q, netName))
  const events = count(filter)
  const items = filter === "all" ? fold(events) : events.map((e) => ({ e }))
  const visible = items.slice(0, shown)
  const refusedRows = count("refused")
  const movedRows = count("moved").length
  const refusedRecently = refusedRows.some((e) => e.at >= Date.now() / 1000 - DAY && !isHarmless(e))
  const named = q ? state.peers.filter((p) => p.name.toLowerCase().includes(q)) : []
  const filtered = filter !== "all" || q !== ""
  const setView = (f: Filter, text = query, keepBack = false) => {
    setViewState({ filter: f, query: text })
    writeView(f, text)
    setShown(PAGE)
    if (!keepBack) setBack(null)
  }
  const updated = Math.floor(log.dataUpdatedAt / 1000)
  const control = "h-10 sm:h-8"

  return (
    <Card tone="stone" className="gap-0 pb-0">
      <CardHeader className="flex flex-row flex-wrap items-start gap-x-4 gap-y-3 pb-4">
        <div className="grid min-w-60 flex-1 gap-1.5">
          <CardTitle>Connection log</CardTitle>
          <Digest log={data} onFilter={(f) => setView(f, "")} />
          <CardDescription className="text-xs">
            Checked every 10 seconds. Keeps the newest {data.limit.toLocaleString()} events.{" "}
            {data.log_refused ? "Refused handshakes are logged." : "Refused handshakes are not logged."}{" "}
            {log.isError ? (
              <span className="text-warning-text">
                Could not refresh: {log.error?.message}. Showing the log from{" "}
                {ago(updated, Math.floor(Date.now() / 1000))}.
              </span>
            ) : (
              <span className="tabular-nums">Updated {ago(updated, Math.floor(Date.now() / 1000))}.</span>
            )}
          </CardDescription>
        </div>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            aria-expanded={settingsOpen}
            aria-controls="connlog-settings"
            onClick={() => setSettingsOpen((o) => !o)}
          >
            <SlidersHorizontalIcon /> Log settings
            <ChevronDownIcon className={cn("transition-transform", settingsOpen && "rotate-180")} />
          </Button>
          <Button
            variant="ghost"
            className="text-muted-foreground"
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
      </CardHeader>
      <CardContent className="grid gap-3 px-0 sm:px-0">
        {settingsOpen && (
          <div id="connlog-settings" className="grid gap-3 px-6 pb-1">
            <RefusedSwitch log={data} />
            <LimitRow key={data.limit} log={data} />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 px-6">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={filter}
            onValueChange={(v) => v && setView(v as Filter)}
            aria-label="Show"
          >
            <ToggleGroupItem value="all" className={cn(control, "flex-none px-3")}>
              All
            </ToggleGroupItem>
            <ToggleGroupItem
              value="refused"
              className={cn(control, "flex-none px-3")}
              aria-label={`Refused, ${plural(refusedRows.length, "row")}${refusedRecently ? ", some in the last 24 hours" : ""}`}
            >
              Refused
              {refusedRows.length > 0 && (
                <span
                  className={cn("tabular-nums", refusedRecently ? "text-destructive-text" : "text-muted-foreground")}
                >
                  {refusedRows.length.toLocaleString()}
                </span>
              )}
            </ToggleGroupItem>
            <ToggleGroupItem value="moved" className={cn(control, "flex-none px-3")}>
              New address
              {movedRows > 0 && <span className="text-muted-foreground tabular-nums">{movedRows}</span>}
            </ToggleGroupItem>
          </ToggleGroup>
          {back && (
            <Button size="sm" variant="ghost" className={control} onClick={() => setView(back.filter, back.query)}>
              <ArrowLeftIcon /> Back to “{back.query}”
            </Button>
          )}
          <div className="relative w-full sm:ml-auto sm:w-64">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={query}
              onChange={(e) => setView(filter, e.target.value)}
              placeholder="Peer, network or address"
              aria-label="Filter by peer, network or address"
              className={cn(control, "pl-8")}
            />
          </div>
        </div>
        {state.dry_run && (
          <p className="px-6 text-xs text-muted-foreground">
            Dry-run mode: no WireGuard interfaces run here, so nothing new is recorded.
          </p>
        )}
        {named.length === 1 && (
          <div className="px-6">
            <PeerSummary
              peer={named[0]}
              status={status}
              log={data}
              filter={filter}
              onShowOwn={() => setView("refused")}
              onShowUnknown={() => {
                setView("refused", "", true)
                setBack({ filter, query })
              }}
            />
          </div>
        )}
        <p className="sr-only" aria-live="polite">
          {filtered ? `${plural(items.length, "row")} shown` : ""}
        </p>
        {items.length === 0 ? (
          <div className="grid justify-items-center gap-3 px-6 pt-4 pb-10 text-center text-sm text-muted-foreground">
            {data.events.length === 0
              ? "Nothing recorded yet. Events appear here as peers connect and go quiet."
              : filter === "refused" && !data.log_refused
                ? "No refusals recorded. Turn on “Log refused handshakes” under Log settings to record them."
                : "No events match."}
            {filtered && data.events.length > 0 && (
              <Button size="sm" variant="outline" onClick={() => setView("all", "")}>
                Show all events
              </Button>
            )}
          </div>
        ) : (
          <>
            {/* a plain table rather than ui/table: its scroll wrapper would stop the headings sticking.
                Fixed columns stop the table jumping as filters change; on a phone the hidden Time and
                Address columns would still take their width, so it is automatic there. */}
            <table className="w-full caption-bottom text-sm sm:table-fixed">
              <caption className="sr-only">Connection log, newest first, grouped by day</caption>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="sticky top-[var(--app-header,0px)] z-10 hidden w-28 bg-tint-stone pl-6 sm:table-cell">
                    Time
                  </TableHead>
                  <TableHead className="sticky top-[var(--app-header,0px)] z-10 w-[40%] bg-tint-stone pl-6 sm:w-48 sm:pl-2">
                    Peer
                  </TableHead>
                  <TableHead className="sticky top-[var(--app-header,0px)] z-10 bg-tint-stone lg:w-[46%]">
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
                            className="sticky top-[calc(var(--app-header,0px)+2.5rem)] z-10 h-8 bg-tint-stone pl-6 text-xs font-semibold text-foreground/80 shadow-[inset_0_0_0_100vmax_var(--color-sunk)]"
                          >
                            {day}
                          </TableHead>
                        </TableRow>
                      )}
                      <EventRow item={item} state={state} onSearch={(text) => setView(filter, text)} />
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
