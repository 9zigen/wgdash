import * as React from "react"
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  GlobeIcon,
  MinusIcon,
  MonitorSmartphoneIcon,
  PencilIcon,
  RefreshCwIcon,
  RouterIcon,
  ServerIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react"

import { InternetBadge } from "@/components/peer-badges"
import { usePeerDialogs } from "@/components/peer-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { changes, type Fix, reason, type Reason, type Way, wayOf } from "@/lib/access"
import type { AppState, Network, Peer } from "@/lib/api"
import { setWay } from "@/lib/links"
import { cn } from "@/lib/utils"

const MARKS: Record<Way, { icon: LucideIcon; tone: string; legend: string; label: (a: string, b: string) => string }> =
  {
    both: {
      icon: CheckIcon,
      tone: "text-success-text",
      legend: "both ways",
      label: (a, b) => `${a} and ${b} can connect to each other`,
    },
    forth: {
      icon: ArrowRightIcon,
      tone: "text-success-text",
      legend: "only row to column",
      label: (a, b) => `${a} can connect to ${b}, which can only reply`,
    },
    back: {
      icon: ArrowLeftIcon,
      tone: "text-muted-foreground",
      legend: "can only reply",
      label: (a, b) => `${a} can only reply to ${b}`,
    },
    none: {
      icon: MinusIcon,
      tone: "text-muted-foreground",
      legend: "no access",
      label: (a, b) => `${a} and ${b} can't reach each other`,
    },
  }

/** Connections that began to work, or stopped, while the page was open. Each one is new for a moment. */
function useNews(peers: Peer[]): Map<string, "gained" | "lost"> {
  const [news, setNews] = React.useState<ReturnType<typeof useNews>>(new Map())
  const before = React.useRef<Set<string> | null>(null)
  const now = peers.flatMap((a) => a.reaches.map((b) => `${a.id}>${b}`)).join()
  React.useEffect(() => {
    const next = new Set(now.split(",").filter(Boolean))
    const old = before.current
    before.current = next
    if (!old) return
    const fresh: ReturnType<typeof useNews> = new Map()
    for (const k of next) if (!old.has(k)) fresh.set(k, "gained")
    for (const k of old) if (!next.has(k)) fresh.set(k, "lost")
    if (!fresh.size) return
    setNews(fresh)
    const t = setTimeout(() => setNews(new Map()), 2500)
    return () => clearTimeout(t)
  }, [now])
  return news
}

/**
 * The background of names that stay in view. It leaves out the edges, where the lines between the rows are.
 */
export const behindNames = "before:absolute before:inset-x-0 before:inset-y-px before:-z-10"

/** For a table's wrapper: what gets the focus in it does not end up behind the header of the page. */
export const clearOfHeader = "[&_button]:scroll-mt-[calc(var(--app-header,0px)+0.75rem)]"

/** With more peers than this, the table gets a scroll area of its own. */
const MANY = 12

/**
 * Lights up the column under the mouse; the row does it with :hover. It goes past React, as the
 * mouse crosses many marks a second and each one would render the whole table again.
 */
function lightColumn(e: React.PointerEvent<HTMLTableElement>) {
  if (e.pointerType !== "mouse") return
  const cell = (e.target as Element).closest<HTMLTableCellElement>("td, th")
  // the name of a network lies across all columns: on the way over it, the column stays lit
  if (!cell || cell.scope === "rowgroup" || cell.hasAttribute("data-lit")) return
  clearColumn(e.currentTarget)
  const col = cell.dataset.col
  if (col) e.currentTarget.querySelectorAll(`[data-col="${col}"]`).forEach((c) => c.setAttribute("data-lit", ""))
}
const clearColumn = (table: HTMLTableElement) =>
  table.querySelectorAll("[data-lit]").forEach((c) => c.removeAttribute("data-lit"))

/** Who can open connections to whom, where each peer's internet goes, and what is public. */
export function AccessMatrix({
  state,
  preview,
  newLinks,
  onAllow,
  onPoint,
  pending,
}: {
  state: AppState
  /** What the network link someone is pointing at would change. */
  preview?: ReturnType<typeof changes>
  /** Links whose devices may still have the old config, as pairKey writes them. */
  newLinks: string[]
  onAllow: (from: Network, to: Network) => void
  /** Someone points at a button that would open this link, or no longer does. */
  onPoint: (link: [from: string, to: string] | null) => void
  pending: boolean
}) {
  // network by network, in the order of the Networks page, so each one is a single block
  const peers = state.networks.flatMap((n) => state.peers.filter((p) => p.enabled && p.network_id === n.id))
  const startsNet = (i: number) => i > 0 && peers[i - 1].network_id !== peers[i].network_id
  // Names and headings stay in view while the table scrolls: a mark means nothing without them. They
  // are opaque for that, so the highlight goes on top. It never fades: a trail behind the mouse looks slow.
  const onTop = "after:pointer-events-none after:absolute after:inset-0"
  const names = cn(
    "sticky left-0 z-10",
    behindNames,
    "before:bg-tint-stone max-sm:min-w-28 max-sm:whitespace-normal max-sm:wrap-anywhere",
  )
  const headings = "relative bg-tint-stone py-2 align-bottom shadow-[inset_0_-1px_0] shadow-foreground/10"
  const netLine = "border-l border-l-foreground/[0.12]"
  // one network needs no name: it is all there is
  const groups = state.networks
    .map((n) => ({ net: n, size: peers.filter((p) => p.network_id === n.id).length }))
    .filter((g) => g.size > 0)
  const named = groups.length > 1
  const news = useNews(peers)
  const grid = React.useRef<HTMLTableElement>(null)
  // by id, so the answer follows its peers when the list changes
  const [asked, setAsked] = React.useState<[string, string] | null>(null)
  const [cursor, setCursor] = React.useState<[number, number]>([0, 1])
  if (!peers.length) return null

  const a = asked && peers.find((p) => p.id === asked[0])
  const b = asked && peers.find((p) => p.id === asked[1])
  const why = a && b ? reason(state, a, b, newLinks) : undefined
  // the one mark that Tab stops at; from there, the arrow keys go on
  const at = cursor[0] < peers.length && cursor[1] < peers.length && cursor[0] !== cursor[1] ? cursor : [0, 1]

  const move = (e: React.KeyboardEvent, i: number, j: number) => {
    if (e.key === "Escape" && asked) return setAsked(null)
    const step = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key]
    if (!step) return
    e.preventDefault()
    let [r, c] = [i + step[0], j + step[1]]
    // over the dot where a peer meets itself
    if (r === c) [r, c] = [r + step[0], c + step[1]]
    const next = grid.current?.querySelector<HTMLElement>(`[data-cell="${r}-${c}"]`)
    next?.focus({ preventScroll: true })
    next?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }
  /** Back to the mark the answer belongs to. */
  const focusAsked = () => grid.current?.querySelector<HTMLElement>('[data-cell][aria-pressed="true"]')?.focus()

  return (
    <Card>
      <CardHeader>
        <CardTitle>Access matrix</CardTitle>
        <CardDescription>
          Which peer (row) can open connections to which peer (column), how each one reaches the internet, and what the
          internet can reach.{peers.length > 1 && " Select a mark to see why."}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <div
          className={cn(
            "@container min-w-0 [&>[data-slot=table-container]]:scroll-pr-3 [&>[data-slot=table-container]]:scroll-pl-48 max-sm:[&>[data-slot=table-container]]:scroll-pl-32",
            clearOfHeader,
            // a long one scrolls in place, or its headings would be gone after a few rows
            peers.length > MANY && "[&>[data-slot=table-container]]:max-h-[80svh]",
          )}
        >
          <Table
            ref={grid}
            aria-label="Access matrix"
            className="[&_td:first-child]:pl-0 [&_th:first-child]:pl-0"
            onPointerOver={lightColumn}
            onPointerLeave={(e) => clearColumn(e.currentTarget)}
          >
            <TableHeader className="sticky top-0 z-20">
              {named && (
                <TableRow className="border-0 hover:bg-transparent">
                  <td className={cn(names, "bg-tint-stone")} />
                  {groups.map((g, k) => (
                    <TableHead
                      key={g.net.id}
                      scope="colgroup"
                      colSpan={g.size}
                      className={cn("h-7 bg-tint-stone px-2 pt-1 pb-0", k > 0 && netLine)}
                    >
                      {/* stays in view next to the pinned names for as long as its peers do */}
                      <span
                        title={g.net.name}
                        className="sticky left-34 inline-block truncate align-middle text-xs font-semibold text-foreground sm:left-50"
                        style={{ maxWidth: `${g.size * 5}rem` }}
                      >
                        {g.net.name}
                      </span>
                    </TableHead>
                  ))}
                  <td colSpan={2} className={cn("bg-tint-stone", netLine)} />
                </TableRow>
              )}
              <TableRow className="hover:bg-transparent">
                <TableHead scope="col" className={cn(headings, names)}>
                  From ↓ / to →
                </TableHead>
                {peers.map((p, j) => (
                  <TableHead
                    key={p.id}
                    scope="col"
                    data-col={j}
                    className={cn(
                      headings,
                      onTop,
                      "w-10 px-1 text-center data-lit:text-foreground data-lit:after:bg-chip",
                      startsNet(j) && netLine,
                    )}
                  >
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="mx-auto line-clamp-2 w-max max-w-20 cursor-default text-xs whitespace-normal">
                          {p.name}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        {p.name} · {p.address}
                      </TooltipContent>
                    </Tooltip>
                  </TableHead>
                ))}
                <TableHead scope="col" className={cn(headings, "border-l border-foreground/[0.07] pl-4")}>
                  Internet
                </TableHead>
                <TableHead scope="col" className={headings}>
                  Reachable from internet
                </TableHead>
              </TableRow>
            </TableHeader>
            {groups.map((g) => (
              <TableBody key={g.net.id}>
                {named && (
                  <TableRow className="hover:bg-transparent">
                    <th scope="rowgroup" colSpan={peers.length + 3} className="bg-chip p-0 text-left">
                      <div className="sticky left-0 w-max max-w-[100cqw] truncate px-2 py-1.5 text-sm font-semibold">
                        {g.net.name}
                      </div>
                    </th>
                  </TableRow>
                )}
                {peers.map(
                  (row, i) =>
                    row.network_id === g.net.id && (
                      <React.Fragment key={row.id}>
                        <TableRow className="group/row transition-none hover:bg-chip">
                          <th
                            scope="row"
                            className={cn(
                              names,
                              onTop,
                              "p-2 pl-0 text-left align-middle group-hover/row:after:bg-chip",
                            )}
                          >
                            <div className={cn("font-medium", named && "pl-2")}>{row.name}</div>
                          </th>
                          {peers.map((col, j) => {
                            if (i === j)
                              return (
                                <TableCell
                                  key={col.id}
                                  data-col={j}
                                  className={cn("px-1 text-center data-lit:bg-chip", startsNet(j) && netLine)}
                                >
                                  <span className="text-muted-foreground">·</span>
                                </TableCell>
                              )
                            const key = `${row.id}>${col.id}`
                            const back = `${col.id}>${row.id}`
                            const will = (k: string, now: boolean) =>
                              now ? !preview?.lost.has(k) : !!preview?.gained.has(k)
                            const way = wayOf(
                              will(key, row.reaches.includes(col.id)),
                              will(back, col.reaches.includes(row.id)),
                            )
                            const { icon: Icon, tone, label } = MARKS[way]
                            const gains = preview?.gained.has(key)
                            const loses = preview?.lost.has(key)
                            const selected = asked?.[0] === row.id && asked[1] === col.id
                            return (
                              <TableCell
                                key={col.id}
                                data-col={j}
                                className={cn("px-1 text-center data-lit:bg-chip", startsNet(j) && netLine)}
                              >
                                <button
                                  type="button"
                                  data-cell={`${i}-${j}`}
                                  tabIndex={at[0] === i && at[1] === j ? 0 : -1}
                                  aria-pressed={selected}
                                  aria-label={label(row.name, col.name)}
                                  onFocus={() => setCursor([i, j])}
                                  onKeyDown={(e) => move(e, i, j)}
                                  onClick={() => {
                                    // not every browser focuses a button that is clicked
                                    setCursor([i, j])
                                    setAsked(selected ? null : [row.id, col.id])
                                  }}
                                  className={cn(
                                    "relative inline-flex size-8 items-center justify-center rounded-lg align-middle outline-none hover:bg-raised focus-visible:ring-2 focus-visible:ring-ring",
                                    tone,
                                    selected && "bg-raised ring-2 ring-nav",
                                    gains && "bg-success/20 ring-2 ring-success-text",
                                    loses && "bg-warning/25 text-warning-text ring-2 ring-warning-text",
                                  )}
                                >
                                  <Icon className="size-4" />
                                  {news.has(key) && (
                                    <span
                                      aria-hidden
                                      className={cn(
                                        "absolute inset-0 animate-arrive rounded-lg ring-2 [animation-delay:0ms]",
                                        news.get(key) === "lost" ? "ring-warning-text" : "ring-success",
                                      )}
                                    />
                                  )}
                                </button>
                              </TableCell>
                            )
                          })}
                          <TableCell className={cn("pl-4", netLine)}>
                            <InternetBadge peer={row} state={state} />
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-wrap gap-1">
                              {row.public_ipv4_resolved && (
                                <Badge variant="public" className="font-mono">
                                  <GlobeIcon /> {row.public_ipv4_resolved}
                                </Badge>
                              )}
                              {row.public_prefixes.map((pp) => (
                                <Badge key={pp} variant="public" className="font-mono">
                                  <GlobeIcon /> {pp}
                                </Badge>
                              ))}
                              {!row.public_ipv4_resolved && !row.public_prefixes.length && (
                                <span className="text-xs text-muted-foreground">—</span>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                        {a && b && a.id === row.id && (
                          <TableRow className="hover:bg-transparent">
                            <TableCell colSpan={peers.length + 3} className="px-0 py-2 whitespace-normal">
                              {/* as wide as what is visible, wherever the table is scrolled to */}
                              <div className={cn("sticky left-0 w-[100cqw]", peers.length > MANY && "pr-4")}>
                                <Answer
                                  key={`${a.id}>${b.id}`}
                                  a={a}
                                  b={b}
                                  why={why!}
                                  state={state}
                                  onAllow={(from, to) => {
                                    // the button is about to go, and the focus with it
                                    focusAsked()
                                    onAllow(from, to)
                                  }}
                                  onPoint={onPoint}
                                  pending={pending}
                                  onClose={() => {
                                    focusAsked()
                                    setAsked(null)
                                  }}
                                />
                              </div>
                            </TableCell>
                          </TableRow>
                        )}
                      </React.Fragment>
                    ),
                )}
              </TableBody>
            ))}
          </Table>
        </div>

        {peers.length > 1 && (
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-label="Marks">
            {Object.values(MARKS).map(({ icon: Icon, tone, legend }) => (
              <li key={legend} className="flex items-center gap-1">
                <Icon className={cn("size-3.5", tone)} aria-hidden /> {legend}
              </li>
            ))}
          </ul>
        )}

        {/* there from the start, so that screen readers notice when it is filled */}
        <p aria-live="polite" className="sr-only">
          {why?.text}
        </p>
      </CardContent>
    </Card>
  )
}

// ----------------------------------------------------------------------------- the answer

/** Tile width, and the wire between two tiles. */
const TILE = 36
const WIRE = 84
const STOPS = { start: 0, vps: TILE + WIRE, end: 2 * (TILE + WIRE) }

/** The way from one peer to the other, as far as a connection gets. */
function Way({ a, b, stop, late }: { a: Peer; b: Peer } & Pick<Reason, "stop" | "late">) {
  const far = stop ? STOPS[stop] : STOPS.end
  const path = `M${TILE / 2} ${TILE / 2}H${far + TILE / 2}`
  const icon = (p: Peer) => (p.routed_subnets.length ? RouterIcon : MonitorSmartphoneIcon)
  const tiles = [
    { key: "start" as const, icon: icon(a), label: a.name, late: late.includes(a) },
    { key: "vps" as const, icon: ServerIcon, label: "VPS", late: false },
    { key: "end" as const, icon: icon(b), label: b.name, late: late.includes(b) },
  ]
  return (
    <div aria-hidden className="relative h-14 shrink-0" style={{ width: STOPS.end + TILE }}>
      <svg className="absolute inset-x-0 top-0 w-full fill-none" height={TILE}>
        <path
          d={`M${TILE / 2} ${TILE / 2}H${STOPS.end + TILE / 2}`}
          strokeWidth={1.5}
          strokeDasharray="4 4"
          className="stroke-foreground/60"
        />
        {far > 0 && (
          <path
            d={path}
            // open, but nothing gets through before the devices have their new config
            {...(late.length ? { strokeDasharray: "4 4" } : { pathLength: 1, strokeDasharray: "1 1" })}
            strokeWidth={2.5}
            className={cn(!late.length && "animate-travel-line", stop ? "stroke-warning-text" : "stroke-success-text")}
          />
        )}
      </svg>
      {far > 0 && !late.length && (
        <span
          className={cn(
            "absolute top-0 left-0 size-2.5 animate-deliver rounded-full",
            stop ? "bg-warning-text" : "bg-success-text",
          )}
          style={{ offsetPath: `path("${path}")` }}
        />
      )}
      {tiles.map(({ key, icon: Icon, label, late: waits }) => (
        <span key={key} className="absolute top-0 text-xs" style={{ left: STOPS[key] }}>
          <span className="relative flex size-9 items-center justify-center rounded-lg bg-background">
            <Icon className="size-4.5" />
            {!stop && !late.length && key === "end" && (
              <span className="absolute inset-0 animate-arrive rounded-lg ring-2 ring-success-text" />
            )}
            {waits && (
              <span className="absolute -top-1.5 -right-1.5 flex size-4.5 animate-arrive items-center justify-center rounded-full bg-foreground text-background">
                <RefreshCwIcon className="size-3" strokeWidth={2.5} />
              </span>
            )}
            {stop === key && (
              <span className="absolute -top-1.5 -right-1.5 flex size-4.5 animate-arrive items-center justify-center rounded-full bg-warning-text text-background">
                <XIcon className="size-3" strokeWidth={3} />
              </span>
            )}
          </span>
          <span
            className={cn(
              "absolute top-10 w-28 truncate",
              // the outer names keep to the edges of the picture instead of sticking out of it
              key === "start"
                ? "left-0"
                : key === "end"
                  ? "right-0 text-right"
                  : "left-1/2 -translate-x-1/2 text-center",
            )}
          >
            {label}
          </span>
        </span>
      ))}
    </div>
  )
}

function Answer({
  a,
  b,
  why,
  state,
  onAllow,
  onPoint,
  pending,
  onClose,
}: {
  a: Peer
  b: Peer
  why: Reason
  state: AppState
  onAllow: (from: Network, to: Network) => void
  onPoint: (link: [from: string, to: string] | null) => void
  pending: boolean
  onClose: () => void
}) {
  const dialogs = usePeerDialogs()
  // under one of the last rows, it may open below the edge of the window
  const box = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    // in braces: some browsers return a promise here, which React would take for a clean-up function
    box.current?.scrollIntoView({ block: "nearest" })
  }, [])
  // a button that goes away while someone points at it does not say so
  React.useEffect(() => () => onPoint(null), [onPoint])
  const link = why.fixes.find((f) => f.kind === "link")
  // the question was about two peers, the button is about two networks
  const opens = link && changes(state, setWay(state, link.from.id, link.to.id, true)).gained.size
  const scope = React.useId()
  const button = (fix: Fix): { key: string; label: React.ReactNode; title?: string; onClick: () => void } => {
    switch (fix.kind) {
      case "link":
        return {
          key: "link",
          // short, with the arrow of the matrix; the full sentence is in the tooltip
          label: (
            <>
              Allow {fix.from.name} <ArrowRightIcon aria-hidden />
              <span className="sr-only">to</span> {fix.to.name}
            </>
          ),
          title: `Lets every peer in “${fix.from.name}” connect to “${fix.to.name}”`,
          onClick: () => onAllow(fix.from, fix.to),
        }
      case "peer":
        return {
          key: fix.peer.id,
          // the name stays: an answer can offer two peers
          label: (
            <>
              <PencilIcon aria-hidden />
              <span className="sr-only">Edit</span> {fix.peer.name}
            </>
          ),
          title: `Edit ${fix.peer.name}`,
          onClick: () => dialogs.open({ peer: fix.peer }),
        }
      case "isolate":
        return {
          key: "isolate",
          label: (
            <>
              <span className="sr-only">Go to</span> Networks <ArrowRightIcon aria-hidden />
            </>
          ),
          title: "Go to Networks",
          onClick: () => (location.hash = "networks"),
        }
    }
  }
  return (
    <div
      ref={box}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
      className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-xl bg-sunk p-4"
    >
      {/* a new answer, or the same question with a new one, plays its way again */}
      <Way key={`${a.id}>${b.id}${why.way}${why.stop}${why.late.length}`} a={a} b={b} stop={why.stop} late={why.late} />
      <div className="grid min-w-0 flex-1 basis-64 gap-2">
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 py-1.5 text-sm wrap-anywhere">{why.text}</p>
          <Button size="icon-sm" variant="ghost" aria-label="Close" onClick={onClose}>
            <XIcon />
          </Button>
        </div>
        {why.fixes.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {why.fixes.map((fix) => {
              const { key, label, title, onClick } = button(fix)
              const points: React.ComponentProps<"button"> =
                fix.kind === "link"
                  ? {
                      "aria-describedby": scope,
                      onPointerEnter: (e) => e.pointerType === "mouse" && onPoint([fix.from.id, fix.to.id]),
                      onPointerLeave: () => onPoint(null),
                      onFocus: (e) => e.target.matches(":focus-visible") && onPoint([fix.from.id, fix.to.id]),
                      onBlur: () => onPoint(null),
                    }
                  : {}
              return (
                <Button
                  key={key}
                  title={title}
                  size="sm"
                  variant="outline"
                  className="h-auto min-h-8 max-w-full wrap-anywhere whitespace-normal"
                  disabled={fix.kind === "link" && pending}
                  onClick={onClick}
                  {...points}
                >
                  {label}
                </Button>
              )
            })}
          </div>
        )}
        {opens !== undefined && (
          <p id={scope} className="text-sm text-muted-foreground">
            {opens ? `Allow opens ${opens} connection${opens > 1 ? "s" : ""}.` : "Allow opens nothing on its own."}
          </p>
        )}
      </div>
    </div>
  )
}
