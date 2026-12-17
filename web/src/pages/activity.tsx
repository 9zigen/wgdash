import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeftIcon,
  ArrowRightLeftIcon,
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
  ShieldXIcon,
  SlidersHorizontalIcon,
  XIcon,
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
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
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
type Filter = "all" | "refused" | "harmless" | "moved"
const FILTERS: Filter[] = ["all", "refused", "harmless", "moved"]
const FILTER_NAME: Record<Filter, string> = {
  all: "All events",
  refused: "Refused",
  harmless: "Harmless",
  moved: "New address",
}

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

/**
 * What a refusal from an unknown client most likely was, with the evidence in words. WireGuard says
 * only why it dropped the packet, so the rest is inferred:
 * - "near": the address is one a peer connects from, so probably that device, or another one
 *   behind the same router, with an old config;
 * - "client": a real WireGuard client set up wrongly. An unknown key passed the server-key check,
 *   which only a config for this server can; a wrong server key that comes back later, or retries
 *   for a while, behaves like a client too;
 * - "scan": one short burst from an address no peer uses, the usual internet background noise.
 */
type Verdict =
  | { kind: "near"; peer: Peer; text: string }
  | { kind: "gone"; name: string; text: string }
  | { kind: "client" | "scan"; text: string }

/** Retrying for this long, at least three times, is how a WireGuard client behaves, not a probe. */
const CLIENT_BURST = 15
/** Coming back after this long is a device that keeps trying, not a single probe. */
const CLIENT_RETURN = 1800

function makeDiagnose(log: ConnLog, state: AppState, status?: Status) {
  const byId = new Map(state.peers.map((p) => [p.id, p]))
  /** a live peer, or the name of a deleted one, by an address it connected from */
  const peerAt = new Map<string, Peer | string>()
  // oldest first, so the latest peer seen at an address wins
  for (const e of [...log.events].reverse()) {
    if (e.kind === "rejected" || !e.peer_id) continue
    const p = byId.get(e.peer_id) ?? e.peer
    if (p) for (const ep of [e.endpoint, e.from]) if (ep) peerAt.set(hostOf(ep), p)
  }
  for (const p of state.peers) {
    const ep = status?.peers[p.public_key]?.endpoint
    if (ep) peerAt.set(hostOf(ep), p)
  }
  const tries = new Map<string, ConnEvent[]>()
  for (const e of log.events) {
    if (e.kind !== "rejected" || e.peer_id || !e.endpoint) continue
    const h = hostOf(e.endpoint)
    if (!tries.has(h)) tries.set(h, [])
    tries.get(h)!.push(e)
  }

  return (e: ConnEvent): Verdict | undefined => {
    if (e.kind !== "rejected" || e.peer_id || !e.endpoint) return undefined
    if (e.reason !== "unknown-key" && e.reason !== "bad-mac") return undefined
    const wrongKey =
      e.reason === "unknown-key" ? "with a key that is no longer a peer here" : "set up with a different server key"
    const host = hostOf(e.endpoint)
    const peer = peerAt.get(host)
    if (typeof peer === "string")
      return {
        kind: "gone",
        name: peer,
        text: `Probably ${peer}, which was removed from this server, or another device behind the same router: it still has a tunnel ${wrongKey}. Delete that tunnel on the device, or re-import a current config.`,
      }
    if (peer)
      return {
        kind: "near",
        peer,
        text: `Probably ${peer.name}, or another device behind the same router, ${wrongKey}. Re-import its config.`,
      }
    if (e.reason === "unknown-key")
      return {
        kind: "client",
        text: "A WireGuard client set up for this server (it has the server's key), but its own key is not a peer: a removed peer, or a config from before its keys changed.",
      }
    const rows = tries.get(host) ?? [e]
    const over = Math.max(...rows.map((r) => r.at)) - Math.min(...rows.map((r) => r.first ?? r.at))
    const burst = e.at - (e.first ?? e.at)
    const like = `, like a WireGuard client: probably a device ${wrongKey}, such as a config for another server.`
    if (rows.length > 1 && over >= CLIENT_RETURN)
      return { kind: "client", text: `Tried at ${rows.length} separate times over ${span(over)}${like}` }
    if (attempts(e) >= 3 && burst >= CLIENT_BURST) return { kind: "client", text: `Retried for ${span(burst)}${like}` }
    // logged before 0.1.16, repeats have no start time: too little to go on
    if (e.first === undefined && attempts(e) > 1) return undefined
    return {
      kind: "scan",
      text: `${attempts(e) === 1 ? "A single attempt" : "One short burst"} from an address no peer uses: probably an internet scanner. Nothing to do.`,
    }
  }
}
type Diagnose = ReturnType<typeof makeDiagnose>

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

/** Refusals that need nothing doing: scans, and a peer's own link-local IPv6 packets. */
const ignorable = (e: ConnEvent, diagnose: Diagnose) => isHarmless(e) || diagnose(e)?.kind === "scan"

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
  return { filter: FILTERS.includes(f) ? f : "all", query: p.get("q") ?? "", day: p.has("d") }
}

/** A new history entry for each deliberate change, so Back undoes it; typing replaces the entry. */
function writeView({ filter, query, day }: View, push: boolean): boolean {
  const p = new URLSearchParams()
  if (filter !== "all") p.set("f", filter)
  if (query) p.set("q", query)
  if (day) p.set("d", "1")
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

// ----------------------------------------------------------------------------- summaries

// ----------------------------------------------------------------------------- open problems

type ProblemKind = "old-config" | "deleted" | "client" | "source" | "quiet" | "flapping"
/** "act": the admin can fix it; "watch": worth knowing, may need a look at the device */
type Tone = "act" | "watch"

/** One thing that needs a look, per source: a peer, a deleted peer, or an address no peer uses. */
type Problem = {
  key: string
  kind: ProblemKind
  title: string
  /** what to do, first: the line someone scanning the cards reads */
  fix: string
  /** why the page thinks so */
  cause: string
  /** the counts and times it rests on */
  evidence: string
  /** the log rows behind it, newest first, shown on the card */
  events: ConnEvent[]
  last: number
  /** the log view that holds the evidence */
  filter: Filter
  search: string
  peer?: Peer
  /** the fix this page can do itself */
  action?: "config" | "edit"
  /** for "edit": the address its traffic came from, which its networks should cover */
  from?: string
}

const PROBLEM: Record<ProblemKind, { label: string; tone: Tone; icon: LucideIcon }> = {
  "old-config": { label: "Old config", tone: "act", icon: KeyRoundIcon },
  deleted: { label: "Deleted peer still trying", tone: "act", icon: UserXIcon },
  source: { label: "Wrong source address", tone: "act", icon: NetworkIcon },
  quiet: { label: "Gone quiet", tone: "watch", icon: CircleMinusIcon },
  client: { label: "Misconfigured client", tone: "watch", icon: CircleQuestionMarkIcon },
  flapping: { label: "Address keeps changing", tone: "watch", icon: ArrowRightLeftIcon },
}

/** Needs action: a kind the admin fixes, or any problem this page has a fix for. */
const actionable = (p: Problem) => PROBLEM[p.kind].tone === "act" || !!p.action

/** A peer with at least this many sessions, silent this many times its usual gap (and over a day), has gone quiet. */
const QUIET_MIN_SESSIONS = 3
const QUIET_FACTOR = 3
/** This many address changes within an hour is one device fighting another for the peer. */
const FLAP_CHANGES = 4
const HOUR = 3600

/** "1 refusal (4 attempts)", or just "4 attempts" when each row is one */
function countText(evs: ConnEvent[]) {
  const n = sum(evs)
  return n === evs.length ? plural(n, "attempt") : `${plural(evs.length, "refusal")} (${plural(n, "attempt")})`
}

/** "a and b", "a, b and c" */
const listText = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`)

/** The usual LAN around an IPv4 address ("192.168.88.15" → "192.168.88.0/24"); none for IPv6. */
function networkOf(ip: string) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.\d+$/.exec(ip)
  return m ? `${m[1]}.${m[2]}.${m[3]}.0/24` : undefined
}

/** A refusal that proves the tunnel was up: data from the peer, dropped for its source address. */
const provesSession = (e: ConnEvent) => e.kind === "rejected" && e.reason === "bad-source" && !!e.peer_id

/**
 * The open problems, the fixable ones first. Everything clears by itself: a refusal after a day
 * without new attempts (or, for an old config, once the peer connects again), a quiet peer when it
 * connects, a flapping one after an hour without changes. The cards and the peer summary both
 * read this.
 */
function findProblems(log: ConnLog, state: AppState, status: Status | undefined, diagnose: Diagnose): Problem[] {
  const now = Math.floor(Date.now() / 1000)
  const byId = new Map(state.peers.map((p) => [p.id, p]))
  const connectedAfter = (peerId: string, t: number) =>
    log.events.some((e) => e.peer_id === peerId && e.kind === "connected" && e.at > t)
  const out: Problem[] = []

  // refusals worth a look in the last day, one problem per source; events are newest first
  type Source = Omit<Problem, "evidence" | "last" | "filter" | "events">
  const groups = new Map<string, { source: Source; evs: ConnEvent[] }>()
  for (const e of log.events) {
    if (e.kind !== "rejected" || e.at < now - DAY || ignorable(e, diagnose)) continue
    const v = diagnose(e)
    const host = hostOf(e.endpoint)
    let source: Source
    if (e.peer_id) {
      const peer = byId.get(e.peer_id)
      const title = peer?.name ?? e.peer ?? host
      source =
        e.reason === "bad-source" && e.from
          ? {
              key: `source:${e.peer_id}`,
              kind: "source",
              title,
              peer,
              search: title,
              action: "edit",
              from: e.from,
              fix: `If ${e.from} is on a network behind ${title}, add that network to the peer`,
              cause: `Its tunnel works, but it sent traffic from ${e.from}, which is not one of its allowed addresses, so WireGuard dropped it.`,
            }
          : {
              key: `source:${e.peer_id}`,
              kind: "source",
              title,
              peer,
              search: title,
              fix: "Check the peer",
              cause: detail(e),
            }
    } else if (v?.kind === "near") {
      const peer = v.peer
      source = {
        key: `near:${peer.id}`,
        kind: "old-config",
        title: peer.name,
        peer,
        search: peer.name,
        action: "config",
        fix: `Re-import the config on ${peer.name}`,
        cause:
          e.reason === "unknown-key"
            ? "Handshakes from the address it uses are refused: they carry a key that is no longer a peer here. It is this device, or another one behind the same router."
            : "Handshakes from the address it uses are refused: they are made for a different server key. It is this device, or another one behind the same router.",
      }
    } else if (v?.kind === "gone") {
      source = {
        key: `gone:${v.name}`,
        kind: "deleted",
        title: v.name,
        search: host,
        fix: `Delete the old tunnel on the device that was ${v.name}`,
        cause: `${v.name} was removed from this server, but a device at its address (or behind the same router) still has its tunnel and keeps trying.`,
      }
    } else {
      source = {
        key: `host:${host}`,
        kind: "client",
        title: host,
        search: host,
        fix: "If you know this device, re-import its config; if not, there is nothing to do",
        cause: v?.text ?? detail(e),
      }
    }
    const g = groups.get(source.key)
    if (g) g.evs.push(e)
    else groups.set(source.key, { source, evs: [e] })
  }
  for (const { source, evs } of groups.values()) {
    const last = evs[0].at
    // an old config is fixed once the peer makes a fresh connection after the last refusal
    if (source.kind === "old-config" && source.peer && connectedAfter(source.peer.id, last)) continue
    const first = Math.min(...evs.map((e) => e.first ?? e.at))
    out.push({
      ...source,
      filter: "refused",
      last,
      events: evs,
      evidence: `${countText(evs)}${last - first >= 60 ? ` over ${span(last - first)}` : ""}, latest ${ago(last, now)}`,
    })
  }

  for (const p of state.peers) {
    if (!p.enabled) continue
    const mine = log.events.filter((e) => e.peer_id === p.id && (e.kind !== "rejected" || provesSession(e)))
    const handshake = status?.peers[p.public_key]?.handshake ?? 0
    const online = handshake > 0 && now - handshake < 180

    // gone quiet: silent far longer than its usual rhythm
    const starts = mine
      .filter((e) => e.kind === "connected")
      .map((e) => e.at)
      .sort((x, y) => x - y)
    // a peer that already has a problem card is not quiet: that card says what it is doing
    const covered = out.some((x) => x.peer?.id === p.id)
    if (!online && !covered && starts.length >= QUIET_MIN_SESSIONS) {
      const gaps = starts
        .slice(1)
        .map((t, i) => t - starts[i])
        .sort((x, y) => x - y)
      const usual = gaps[Math.floor(gaps.length / 2)]
      const lastOk = Math.max(handshake, ...mine.map((e) => e.at))
      const silent = now - lastOk
      // its last real sign of life may say why it stopped (link-local noise proves the tunnel was
      // up, but says nothing about what is wrong)
      const lastSign = mine.find((e) => !isHarmless(e))
      // handshakes refused since then: it is reaching the server with the wrong keys
      const refusedSince = log.events.find((e) => {
        if (e.kind !== "rejected" || e.at <= lastOk) return false
        const v = diagnose(e)
        return v?.kind === "near" && v.peer.id === p.id
      })
      if (silent > Math.max(DAY, QUIET_FACTOR * usual)) {
        const base = {
          key: `quiet:${p.id}`,
          kind: "quiet" as const,
          title: p.name,
          peer: p,
          filter: "all" as const,
          search: p.name,
          last: lastOk,
          evidence: `usually every ${span(usual)}, nothing working for ${span(silent)}`,
        }
        if (refusedSince)
          out.push({
            ...base,
            action: "config",
            events: [refusedSince, ...mine.slice(0, 2)],
            fix: `Re-import the config on ${p.name}`,
            cause: `It still reaches the server, but its handshakes are refused, the latest ${ago(refusedSince.at, now)}: its config has old keys.`,
          })
        else if (lastSign && provesSession(lastSign) && lastSign.from)
          out.push({
            ...base,
            action: "edit",
            from: lastSign.from,
            events: mine.slice(0, 3),
            fix: `If ${lastSign.from} is on a network behind ${p.name}, add that network to the peer`,
            cause: `Its last traffic, ${ago(lastSign.at, now)}, came from ${lastSign.from}, which is not one of its allowed addresses, so WireGuard dropped it.`,
          })
        else
          out.push({
            ...base,
            events: mine.slice(0, 3),
            fix: `Check that ${p.name} is on, online and has its tunnel switched on`,
            cause: `It usually connects every ${span(usual)}, but nothing has come from it for ${span(silent)}.`,
          })
      }
    }

    // address keeps changing: two devices with one config, or a router with two internet links
    const moves = mine.filter((e) => e.kind === "roamed")
    if (moves.length && now - moves[0].at < HOUR) {
      const burst = moves.filter((e) => e.at >= moves[0].at - HOUR)
      if (burst.length >= FLAP_CHANGES) {
        const hosts = [
          ...new Set(
            burst
              .flatMap((e) => [e.endpoint, e.from])
              .filter((x): x is string => !!x)
              .map(hostOf),
          ),
        ]
        out.push({
          key: `flap:${p.id}`,
          kind: "flapping",
          title: p.name,
          peer: p,
          filter: "moved",
          search: p.name,
          last: moves[0].at,
          events: burst,
          fix: `Give each device that uses ${p.name}'s config its own peer`,
          cause: `Its address keeps switching between ${listText(hosts.slice(0, 3))}: usually one config on two devices, which take the tunnel from each other, or a router with two internet links.`,
          evidence: `${plural(burst.length, "change")} over ${span(moves[0].at - burst[burst.length - 1].at)}, the latest ${ago(moves[0].at, now)}`,
        })
      }
    }
  }

  return out.sort((x, y) => Number(actionable(y)) - Number(actionable(x)) || y.last - x.last)
}

/** The fix this page can do itself; the others are on the device, and the card says so. */
function FixButton({ problem }: { problem: Problem }) {
  const dialogs = usePeerDialogs()
  const { action, peer } = problem
  if (!peer || !action) return null
  const forPeer = <span className="sr-only"> for {peer.name}</span>
  return action === "config" ? (
    <Button size="sm" className="h-11 sm:h-8" onClick={() => dialogs.showConfig(peer.id)}>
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
                why: `Its traffic came from ${problem.from}, which none of its addresses or networks cover. If that address is on a network behind ${peer.name}, add the network here.`,
                suggest: networkOf(problem.from),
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
  const k = isHarmless(e) ? { ...KIND.disconnected, label: "Dropped" } : KIND[e.kind]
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

/** The id of a problem's card, so the peer summary can point at it. */
const problemId = (p: Problem) => `problem-${p.key.replace(/[^a-z0-9]+/gi, "-")}`

function ProblemCard({ problem, onOpenLog }: { problem: Problem; onOpenLog: () => void }) {
  const [open, setOpen] = React.useState(false)
  const id = React.useId()
  const k = PROBLEM[problem.kind]
  const act = actionable(problem)
  const more = problem.events.length - EVIDENCE_SHOWN
  return (
    <li id={problemId(problem)} tabIndex={-1} className="grid gap-2 rounded-xl bg-raised p-3 text-sm outline-none">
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
            </span>
            <span className="[overflow-wrap:anywhere] text-muted-foreground">{problem.title}</span>
          </p>
          <p className="font-medium text-pretty">{problem.fix}.</p>
          <p className="leading-relaxed text-pretty text-muted-foreground">{problem.cause}</p>
          <p className="text-xs text-muted-foreground tabular-nums">{problem.evidence}</p>
        </div>
        <div className="flex flex-wrap items-start gap-2">
          <FixButton problem={problem} />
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
        </div>
      </div>
      {open && (
        <div id={id} className="grid gap-2 border-t border-foreground/10 pt-2 text-xs">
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
}: {
  title: string
  problems: Problem[]
  onOpenLog: (p: Problem) => void
}) {
  const [all, setAll] = React.useState(false)
  const id = React.useId()
  if (!problems.length) return null
  const shown = all ? problems : problems.slice(0, PROBLEMS_SHOWN)
  return (
    <section aria-labelledby={id} className="grid gap-2 px-6">
      <h3 id={id} className="text-sm font-semibold">
        {title} <span className="font-normal text-muted-foreground tabular-nums">{problems.length}</span>
      </h3>
      <ul className="grid gap-2">
        {shown.map((p) => (
          <ProblemCard key={p.key} problem={p} onOpenLog={() => onOpenLog(p)} />
        ))}
      </ul>
      {problems.length > shown.length && (
        <Button size="sm" variant="ghost" className="h-11 justify-self-start sm:h-8" onClick={() => setAll(true)}>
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
  const harmless = recent.filter((e) => e.kind === "rejected" && ignorable(e, diagnose)).length
  const connects = recent.filter((e) => e.kind === "connected").length
  return (
    <p className="text-sm text-muted-foreground">
      Last 24 hours: {plural(connects, "connection")}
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
  let action: React.ReactNode = null
  if (problem) {
    // the card above already explains it: say which, and offer the way there, rather than repeat it
    text = `${lead}. ${problem.fix}: see “${PROBLEM[problem.kind].label}” under open problems.`
    action = (
      <>
        <FixButton problem={problem} />
        <Button
          size="sm"
          variant="outline"
          className="h-11 sm:h-8"
          onClick={() => {
            const card = document.getElementById(problemId(problem))
            card?.scrollIntoView({ block: "center" })
            card?.focus({ preventScroll: true })
          }}
        >
          Go to the problem
        </Button>
      </>
    )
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
        <Button size="sm" variant="outline" onClick={onShowOwn}>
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
        <Button size="sm" variant="outline" onClick={onShowOwn}>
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
      <Button size="sm" variant="outline" onClick={onShowUnknown}>
        <ShieldXIcon /> Show all refusals
      </Button>
    )
  } else {
    text =
      "Not connected, and no refused handshakes in the log: the device is probably not reaching the server at all (wrong endpoint, port blocked, or offline)."
  }
  if (harmless)
    text += ` WireGuard also dropped ${plural(harmless, "IPv6 link-local packet")} from it, which the device sends by itself. They are harmless; to stop them, turn off IPv6 on its WireGuard interface.`

  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-2 rounded-xl bg-raised p-3 text-sm">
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
    ? { ...KIND.disconnected, label: `Online ${span(e.at - start.at)}` }
    : isHarmless(e)
      ? { ...KIND.disconnected, label: "Dropped" }
      : verdict?.kind === "scan"
        ? { ...KIND.disconnected, label: "Scan", icon: RadarIcon }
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
        ;(from?.isConnected ? from : filters.current?.querySelector<HTMLElement>("[data-state=on]"))?.focus()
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
  const acting = problems.filter(actionable)
  const watching = problems.filter((p) => !actionable(p))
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
  const refusedRows = count("refused")
  const harmlessRows = count("harmless").length
  const movedRows = count("moved").length
  const refusedRecently = refusedRows.some((e) => e.at >= Date.now() / 1000 - DAY)
  const filtered = filter !== "all" || q !== "" || day
  /** typing replaces the history entry; anything else adds one, so Back undoes it */
  const setView = (f: Filter, text = query, opts: { typing?: boolean; day?: boolean } = {}) => {
    const next = { filter: f, query: text, day: opts.day ?? day }
    setViewState(next)
    writeView(next, !opts.typing)
    setShown(PAGE)
    setBack(null)
  }
  /** narrowing from a row or a summary: offer the way back, and bring the summary into view */
  const drill = (f: Filter, text: string, opts: { day?: boolean } = {}) => {
    const next = { filter: f, query: text, day: opts.day ?? day }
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
  const control = "h-11 sm:h-8"
  // the chosen filter is a solid fill, so it reads at a glance against the panel in both themes
  const option = cn(
    control,
    "flex-none px-3 data-[state=on]:bg-foreground data-[state=on]:text-background dark:data-[state=on]:bg-foreground data-[state=on]:hover:bg-foreground/90 data-[state=on]:hover:text-background data-[state=on]:[&_.count]:text-background/75",
  )

  return (
    <Card tone="stone" className="gap-0 pb-0">
      <CardHeader className="grid gap-1.5 pb-4">
        <CardTitle className={cn(acting.length && "text-destructive-text")}>
          {acting.length
            ? `${acting.length} to fix${watching.length ? ` · ${watching.length} to watch` : ""}`
            : watching.length
              ? `Nothing to fix · ${watching.length} to watch`
              : "No open problems"}
        </CardTitle>
        <StatusLine log={data} diagnose={diagnose} onHarmless={() => drill("harmless", "", { day: true })} />
      </CardHeader>
      <CardContent className="grid grid-cols-[minmax(0,1fr)] gap-3 px-0 sm:px-0">
        <ProblemGroup title="Needs action" problems={acting} onOpenLog={(p) => drill(p.filter, p.search)} />
        <ProblemGroup title="Worth knowing" problems={watching} onOpenLog={(p) => drill(p.filter, p.search)} />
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
                <span className="tabular-nums">Updated {ago(updated, Math.floor(Date.now() / 1000))}.</span>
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
            // four filters are wider than a phone: scroll them rather than stretch the table
            className="max-w-full overflow-x-auto [mask-image:linear-gradient(to_right,black_85%,transparent)] sm:[mask-image:none]"
          >
            <ToggleGroupItem value="all" className={option}>
              All
            </ToggleGroupItem>
            <ToggleGroupItem
              value="refused"
              className={option}
              aria-label={`Refused, ${plural(refusedRows.length, "row")} in the log${refusedRecently ? ", some in the last 24 hours" : ""}`}
            >
              Refused
              {refusedRecently && <span aria-hidden className="size-1.5 rounded-full bg-destructive" />}
              {refusedRows.length > 0 && (
                <span className="count text-muted-foreground tabular-nums">{refusedRows.length.toLocaleString()}</span>
              )}
            </ToggleGroupItem>
            <ToggleGroupItem
              value="harmless"
              className={option}
              aria-label={`Harmless, ${plural(harmlessRows, "row")} in the log`}
            >
              Harmless
              {harmlessRows > 0 && (
                <span className="count text-muted-foreground tabular-nums">{harmlessRows.toLocaleString()}</span>
              )}
            </ToggleGroupItem>
            <ToggleGroupItem
              value="moved"
              className={option}
              aria-label={`New address, ${plural(movedRows, "row")} in the log`}
            >
              New address
              {movedRows > 0 && <span className="count text-muted-foreground tabular-nums">{movedRows}</span>}
            </ToggleGroupItem>
          </ToggleGroup>
          {day && (
            <Button
              size="sm"
              variant="outline"
              className={control}
              aria-label="Last 24 hours only: show the whole log"
              onClick={() => setView(filter, query, { day: false })}
            >
              Last 24 hours <XIcon />
            </Button>
          )}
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
          <div className="relative w-full sm:ml-auto sm:w-64">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={query}
              onChange={(e) => setView(filter, e.target.value, { typing: true })}
              placeholder="Peer, network or address"
              aria-label="Filter by peer, network or address"
              className={cn(control, "pl-8")}
            />
          </div>
        </div>
        {named.length === 1 && (
          <div className="px-6">
            <PeerSummary
              peer={named[0]}
              status={status}
              log={data}
              filter={filter}
              diagnose={diagnose}
              problem={problems.find((p) => p.peer?.id === named[0].id)}
              onShowOwn={() => drill("refused", query)}
              onShowUnknown={() => drill("refused", "")}
            />
          </div>
        )}
        <p className="sr-only" aria-live="polite">
          {filtered
            ? `${FILTER_NAME[filter]}${q ? ` matching “${query.trim()}”` : ""}${day ? ", last 24 hours" : ""}: ${plural(items.length, "row")}`
            : ""}
        </p>
        {items.length === 0 ? (
          <div className="grid justify-items-center gap-3 px-6 pt-4 pb-10 text-center text-sm text-muted-foreground">
            {data.events.length === 0
              ? "Nothing recorded yet. Events appear here as peers connect and go quiet."
              : filter === "refused" && !data.log_refused
                ? "No refusals recorded. Turn on “Log refused handshakes” under Log settings to record them."
                : "No events match."}
            {filtered && data.events.length > 0 && (
              <Button size="sm" variant="outline" onClick={() => setView("all", "", { day: false })}>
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
