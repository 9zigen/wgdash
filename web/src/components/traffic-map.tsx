import * as React from "react"
import {
  ClockIcon,
  GlobeIcon,
  HouseIcon,
  NetworkIcon,
  RouteIcon,
  ServerIcon,
  TriangleAlertIcon,
  UserLockIcon,
  type LucideIcon,
} from "lucide-react"

import { usePeerDialogs } from "@/components/peer-dialog"
import { Badge } from "@/components/ui/badge"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { AppState, Network } from "@/lib/api"
import type { Links } from "@/lib/links"
import {
  describePaths,
  gets,
  internetOf,
  isEmpty,
  publicIn,
  publicOf,
  sitesIn,
  standing,
  type Standing,
  waitsFor,
  withoutInternet,
} from "@/lib/traffic-paths"
import { cn } from "@/lib/utils"

// The map on the Routing page: the networks, the VPS, and everything the VPS can pass their traffic on to.
// One network at a time is followed: its lines are drawn, and packets run along them. A packet goes in
// once and leaves the VPS on every way that is open. One that only gets replies is met by packets that
// come from the other side.

const STANDING: Record<Standing, string> = {
  own: "Its peers can reach each other",
  isolated: "Its peers can't reach each other",
  both: "Can connect, both ways",
  forth: "Can connect",
  back: "Can only reply",
  none: "Not linked",
}

/** The same, for what a network link would change. */
const previewOf = (is: Standing) =>
  is === "both"
    ? "Could connect, both ways"
    : is === "forth"
      ? "Could connect"
      : is === "back"
        ? "Could then only reply"
        : "Could no longer connect"

/** A link in small text, with room for a finger around it. */
const textLink =
  "relative min-h-6 link after:absolute after:-inset-x-2 after:inset-y-0 pointer-coarse:after:-inset-y-2.5"

/** With more unlinked networks than this, they fold into one row; with one more in all, a phone gets a select. */
const FEW = 3

// ----------------------------------------------------------------------------- lines

/** Half a tile, the gap a line keeps from it, and the size of a bend where the map runs down. */
const R = 18
const GAP = 5
const BEND = 14
/** How far the way in from the internet runs beside the way out. */
const BESIDE = 7

interface Places {
  /** On a narrow screen, the way runs down along the left edge. */
  down: boolean
  vps: { x: number; y: number }
  /** Where the line of a network leaves its box. */
  from: Record<string, { x: number; y: number }>
  /** The middle of the tile of everything that traffic can go to. */
  to: Record<string, { x: number; y: number }>
}

/**
 * From a network into the VPS. The way in from the internet has a lane of its own, on the side where it
 * crosses no other line: above the rest, or inside the bends where the map runs down.
 */
function wayIn({ down, vps, from }: Places, id: string, beside = false) {
  const a = from[id]
  if (down) {
    const [x, y] = beside ? [vps.x + BESIDE, a.y + BESIDE] : [vps.x, a.y]
    return `M${a.x} ${y}C${x} ${y} ${x} ${y} ${x} ${y + BEND}L${x} ${vps.y}`
  }
  const [y, hub] = beside ? [a.y - BESIDE, vps.y - BESIDE] : [a.y, vps.y]
  const mid = (a.x + vps.x - R) / 2
  return `M${a.x} ${y}C${mid} ${y} ${mid} ${hub} ${vps.x - R} ${hub}L${vps.x} ${hub}`
}

/** From the VPS to where the traffic goes. `off` keeps two lines to the same tile apart. */
function wayOut({ down, vps, to }: Places, id: string, off = 0, beside = false) {
  const b = to[id]
  const [y, end] = [b.y + off, b.x - R - GAP]
  if (down) {
    const x = vps.x + (beside ? BESIDE : 0)
    return `M${x} ${vps.y}L${x} ${y - BEND}C${x} ${y} ${x} ${y} ${end} ${y}`
  }
  const hub = vps.y - (beside ? BESIDE : 0)
  const mid = (vps.x + R + end) / 2
  return `M${vps.x} ${hub}L${vps.x + R} ${hub}C${mid} ${hub} ${mid} ${y} ${end} ${y}`
}

type Mark = "both" | "forth" | "back" | "stop"

/** At the end of a line: who can open connections, or that nobody can. */
function End({ x, y, mark }: { x: number; y: number; mark: Mark }) {
  return (
    <path
      transform={`translate(${x} ${y})${mark === "back" ? " rotate(180)" : ""}`}
      d={
        mark === "stop"
          ? "M-3.5 -3.5L3.5 3.5M3.5 -3.5L-3.5 3.5"
          : "M-5 -4.5L0 0L-5 4.5" + (mark === "both" ? "M-9.5 -4.5L-14.5 0L-9.5 4.5" : "")
      }
      className="fill-none stroke-current"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  )
}

/** Whether connections go out on a line, and whether they come in. */
const goes = (m: Mark) => m === "both" || m === "forth"
const comes = (m: Mark) => m === "both" || m === "back"

interface Line {
  key: string
  mark: Mark
  /** Set while someone points at a network link that would change this line. */
  change?: "gained" | "lost"
  /** Connections that come in from the internet. */
  open?: boolean
  off?: number
  /** Allowed, but nobody is there to send anything, or devices don't know the way yet. */
  quiet?: boolean
}

/** For lines that nothing gets through. Opaque, like the others: they share a stretch where the map runs down. */
const FAINT = "text-[color-mix(in_oklab,var(--foreground)_55%,var(--tint-mint))]"

const lineTone = ({ mark, change, open, quiet }: Line) =>
  change === "gained"
    ? "text-success-text"
    : change === "lost"
      ? "text-warning-text"
      : open
        ? "text-public-text"
        : mark === "stop" || quiet
          ? FAINT
          : "text-muted-foreground"

const rank = ({ mark, quiet }: Line) => (mark === "stop" ? 0 : quiet ? 1 : 2)

function Packet({ path, leg, back, tone }: { path: string; leg: 1 | 2; back?: boolean; tone?: string }) {
  return (
    <span
      className={cn(
        "absolute top-0 left-0 size-2 rounded-full",
        leg === 1 ? "animate-packet-1" : "animate-packet-2",
        back && "packet-back",
        tone ?? "bg-foreground",
      )}
      style={{ offsetPath: `path("${path}")` }}
    />
  )
}

// ----------------------------------------------------------------------------- the map

function Tile({ icon: Icon, className, ...props }: { icon: LucideIcon } & React.ComponentProps<"span">) {
  return (
    <span
      className={cn("relative flex size-9 shrink-0 items-center justify-center rounded-lg bg-background", className)}
      {...props}
    >
      <Icon className="size-4.5" aria-hidden />
    </span>
  )
}

export function TrafficMap({
  state,
  shown,
  onShow,
  newLinks,
  preview,
}: {
  state: AppState
  /** The network to follow. The first one, as long as nobody picked one. */
  shown: string | null
  onShow: (network: string) => void
  /** Links whose devices may still have the old config, as pairKey writes them. */
  newLinks: string[]
  /** The network link someone is pointing at, and how the links would be then. */
  preview?: {
    from: string
    to: string
    links: Links
    /** Whether any peer could connect, or no longer, because of it. */
    noticed: boolean
  }
}) {
  const id = React.useId()
  const dialogs = usePeerDialogs()
  const nets = state.networks
  const [pointed, setPointed] = React.useState<string | null>(null)
  const [unfolded, setUnfolded] = React.useState(false)
  const find = (net?: string | null) => nets.find((n) => n.id === net)
  const picked = find(shown) ?? nets[0]
  const many = nets.length > FEW + 1
  const net: Network | undefined = find(preview?.from) ?? find(pointed) ?? picked

  // ---- where things are
  const box = React.useRef<HTMLDivElement>(null)
  const [places, setPlaces] = React.useState<Places | null>(null)
  const measure = React.useCallback(() => {
    const map = box.current
    const hub = map?.querySelector("[data-hub]")?.getBoundingClientRect()
    if (!map || !hub) return
    const o = map.getBoundingClientRect()
    const all = (name: "from" | "to") =>
      [...map.querySelectorAll<HTMLElement>(`[data-${name}]`)]
        .map((el) => [el.dataset[name]!, el.getBoundingClientRect()] as const)
        // the list of networks or the select, whichever is there at this width
        .filter(([, r]) => r.width > 0)
    const sources = all("from")
    const down = sources.some(([, r]) => r.right > hub.left)
    const next: Places = {
      down,
      vps: { x: hub.x + R - o.x, y: hub.y + R - o.y },
      from: Object.fromEntries(
        sources.map(([key, r]) => [key, { x: (down ? r.left : r.right) - o.x, y: r.y + r.height / 2 - o.y }]),
      ),
      to: Object.fromEntries(all("to").map(([key, r]) => [key, { x: r.x + R - o.x, y: r.y + R - o.y }])),
    }
    setPlaces((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next))
  }, [])
  // a longer name or one more LAN moves the rest
  React.useLayoutEffect(measure)
  React.useEffect(() => {
    const ro = new ResizeObserver(measure)
    if (box.current) ro.observe(box.current)
    return () => ro.disconnect()
  }, [measure])

  // Looking at other networks must not move the page below up and down: the map stays as tall as it got,
  // until another one is picked, or its width or what it shows changes.
  const hold = React.useRef<{ scene: unknown[]; height: number }>({ scene: [], height: 0 })
  React.useLayoutEffect(() => {
    const map = box.current
    if (!map) return
    const scene = [picked?.id, unfolded, state, map.offsetWidth]
    if (scene.some((x, i) => x !== hold.current.scene[i])) {
      map.style.minHeight = ""
      hold.current = { scene, height: 0 }
    }
    hold.current.height = Math.max(hold.current.height, map.offsetHeight)
    map.style.minHeight = `${hold.current.height}px`
  })

  // Packets wait until the map is in view, and don't run on when it no longer is.
  const [inView, setInView] = React.useState(false)
  const [seen, setSeen] = React.useState(false)
  React.useEffect(() => {
    const io = new IntersectionObserver(
      ([e]) => {
        setInView(e.isIntersecting)
        if (e.isIntersecting) setSeen(true)
      },
      { threshold: 0.4 },
    )
    if (box.current) io.observe(box.current)
    return () => io.disconnect()
  }, [])

  if (!net) return <p className="text-sm text-muted-foreground">Add a network to see where its traffic can go.</p>

  // ---- the ways of this network
  const links = preview?.links ?? state
  const ways = nets.map((n) => ({ n, is: standing(links, net, n) }))
  const changed = (n: Network) =>
    preview?.to === n.id ? (gets(standing(links, net, n)) ? ("gained" as const) : ("lost" as const)) : undefined
  const waits = (n: Network) =>
    n === net || changed(n) || standing(links, net, n) === "none" ? undefined : waitsFor(state, newLinks, net, n)
  const isPublic = publicIn(state, net).length > 0
  const others = nets.flatMap((n) => (n === net ? [] : publicIn(state, n).map((p) => `${p.name} (${n.name})`)))
  const internet = internetOf(state, net)
  // By the links as they are: pointing at one takes it out of the pile, but must not unfold the others.
  const closed = ways.filter(({ n }) => standing(state, net, n) === "none")
  const folds = closed.length > FEW
  const pile = folds && !unfolded ? closed.filter(({ n }) => !changed(n)) : []
  const visible = ways.filter((w) => !pile.includes(w))
  const lines: Line[] = [
    {
      key: "internet",
      mark: internet.open ? "forth" : "stop",
      off: isPublic ? BESIDE : 0,
      quiet: internet.unused,
    },
    ...visible.map(({ n, is }) => ({
      key: n.id,
      mark: is === "own" ? ("forth" as const) : is === "none" || is === "isolated" ? ("stop" as const) : is,
      change: changed(n),
      quiet: isEmpty(state, n) || isEmpty(state, net) || !!waits(n),
    })),
  ]
  if (pile.length > 0) lines.push({ key: "pile", mark: "stop" })
  if (isPublic) lines.push({ key: "internet", mark: "back", open: true, off: -BESIDE })

  const sends = lines.some((l) => goes(l.mark) && !l.quiet)
  const answers = lines.some((l) => !l.open && !l.quiet && comes(l.mark))
  const following = pointed === net.id && !preview
  const packets = places && (following ? inView : seen)
  // a new scene starts its packets again: they would be out of step with each other
  const scene = [net.id, following, ...lines.map((l) => l.key + l.mark + !!l.quiet)].join()
  const ready = places && places.from[net.id] && lines.every((l) => places.to[l.key]) ? places : null

  return (
    <div
      ref={box}
      // from the top: a longer list on the right must not move the boxes under the mouse
      className="relative grid content-start gap-y-6 @2xl:grid-cols-[minmax(10rem,15rem)_minmax(3rem,1fr)_auto_minmax(5rem,1.4fr)_minmax(16rem,26rem)] @2xl:items-start"
    >
      {/* clipped, like the packets: until a new width is measured, old lines would make the page wider */}
      <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-hidden">
        {places &&
          nets.map(
            (n) =>
              n.id !== net.id &&
              places.from[n.id] && (
                <path key={n.id} d={wayIn(places, n.id)} className="fill-none stroke-foreground/25" strokeWidth={1.5} />
              ),
          )}
        {ready && (
          <>
            {/* what stops goes below what is only allowed, and that below what gets through */}
            {[...lines]
              .sort((a, b) => rank(a) - rank(b))
              .map((l) => {
                const d = wayOut(ready, l.key, l.off, l.open)
                const solid = goes(l.mark)
                return (
                  <g key={`${l.key}${l.open ? "-in" : ""}`} className={lineTone(l)}>
                    <path
                      // drawn anew for another network, or when a link opens
                      key={`${net.id}-${l.mark}`}
                      d={d}
                      className={cn("fill-none stroke-current", (solid || l.open) && "animate-draw")}
                      style={{ animationDelay: "120ms" }}
                      strokeWidth={l.mark === "stop" || (l.quiet && !l.change) ? 1.5 : 2}
                      {...(solid || l.open ? { pathLength: 1, strokeDasharray: "1 1" } : { strokeDasharray: "4 4" })}
                    />
                    {!l.open && (
                      <End
                        x={ready.to[l.key].x - R - GAP - (l.mark === "stop" || l.mark === "back" ? 5 : 0)}
                        y={ready.to[l.key].y + (l.off ?? 0)}
                        mark={l.mark}
                      />
                    )}
                  </g>
                )
              })}
            {isPublic && (
              <g key={`${net.id}-in`} className="text-public-text">
                <path
                  d={wayIn(ready, net.id, true)}
                  pathLength={1}
                  strokeDasharray="1 1"
                  className="animate-draw fill-none stroke-current"
                  strokeWidth={2}
                />
                {/* where it arrives: this one goes all the way to the network */}
                <End
                  x={ready.from[net.id].x + (ready.down ? -2 : 2)}
                  y={ready.from[net.id].y + (ready.down ? BESIDE : -BESIDE)}
                  mark={ready.down ? "forth" : "back"}
                />
              </g>
            )}
            <path
              key={net.id}
              d={wayIn(ready, net.id)}
              pathLength={1}
              strokeDasharray="1 1"
              className={cn(
                "animate-draw fill-none stroke-current",
                sends || answers ? "text-muted-foreground" : FAINT,
              )}
              strokeWidth={sends || answers ? 2 : 1.5}
            />
          </>
        )}
      </svg>
      {packets && ready && (
        <div
          key={scene}
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 overflow-hidden",
            following ? "[--packets:infinite]" : "[--packets:2]",
          )}
        >
          {sends && <Packet path={wayIn(ready, net.id)} leg={1} />}
          {answers && <Packet path={wayIn(ready, net.id)} leg={2} back />}
          {isPublic && <Packet path={wayIn(ready, net.id, true)} leg={2} back tone="bg-public-text" />}
          {lines.map((l) => {
            const path = wayOut(ready, l.key, l.off, l.open)
            if (l.open) return <Packet key="in" path={path} leg={1} back tone="bg-public-text" />
            if (l.quiet) return null
            return (
              <React.Fragment key={l.key}>
                {goes(l.mark) && <Packet path={path} leg={2} />}
                {comes(l.mark) && <Packet path={path} leg={1} back />}
              </React.Fragment>
            )
          })}
        </div>
      )}

      {/* the VPS goes with the list of networks, whose height stays the same whichever is followed */}
      <div className="contents @2xl:col-span-3 @2xl:grid @2xl:grid-cols-subgrid @2xl:items-center">
        <div
          role="radiogroup"
          aria-label="Network to follow"
          className={cn("relative grid gap-2 pl-12 @2xl:pl-0", many && "@max-2xl:hidden")}
          // not on the way from one network to the next
          onPointerLeave={() => setPointed(null)}
        >
          {nets.map((n) => {
            const broken = !!internetOf(state, n).fault
            return (
              <label
                key={n.id}
                data-from={n.id}
                data-followed={(n.id === net.id && n.id !== picked.id) || undefined}
                onPointerEnter={(e) => e.pointerType === "mouse" && setPointed(n.id)}
                // the picked one stays marked while the mouse, or a network link, shows another
                className="group relative grid cursor-pointer gap-0.5 rounded-xl bg-raised px-3 py-2.5 text-sm has-checked:bg-foreground has-checked:text-background has-focus-visible:ring-2 has-focus-visible:ring-ring has-focus-visible:ring-offset-2 has-focus-visible:ring-offset-tint-mint data-followed:bg-background data-followed:inset-ring-2 data-followed:inset-ring-foreground/70"
              >
                <input
                  type="radio"
                  name={id}
                  className="sr-only"
                  checked={n.id === picked.id}
                  aria-describedby={`${id}-${n.id}`}
                  onChange={() => onShow(n.id)}
                  onFocus={(e) => e.target.matches(":focus-visible") && setPointed(n.id)}
                  onBlur={() => setPointed(null)}
                />
                <span className="flex items-start justify-between gap-2 font-medium">
                  <span className="min-w-0 wrap-anywhere">{n.name}</span>
                  {broken && (
                    <TriangleAlertIcon
                      role="img"
                      aria-label="Internet blocked"
                      className="mt-0.5 size-4 shrink-0 text-warning-text group-has-checked:text-background"
                    />
                  )}
                </span>
                <span className="font-mono text-xs text-muted-foreground group-has-checked:text-background/80">
                  {n.cidr}
                </span>
                <Without state={state} n={n} className="mt-1 group-has-checked:text-background/80" />
                <span id={`${id}-${n.id}`} hidden>
                  {describePaths(state, n, newLinks)}
                </span>
              </label>
            )
          })}
        </div>

        {many && (
          // a long list would push what it changes off a small screen
          <div className="relative grid gap-1.5 pl-12 @2xl:hidden">
            <Select value={net.id} onValueChange={onShow}>
              <SelectTrigger
                data-from={net.id}
                aria-label="Network to follow"
                aria-describedby={`${id}-select`}
                className="w-full data-[size=default]:h-11"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {nets.map((n) => (
                  <SelectItem key={n.id} value={n.id} className="pointer-coarse:min-h-11">
                    {n.name} <span className="font-mono text-xs text-muted-foreground">{n.cidr}</span>
                    {internetOf(state, n).fault && (
                      <TriangleAlertIcon role="img" aria-label="Internet blocked" className="text-warning-text" />
                    )}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Without state={state} n={net} />
            {/* the list would show it at once; a closed select hides it */}
            {/* apart enough that the room for a finger around them doesn't overlap */}
            <div className="mt-1.5 grid gap-1.5 empty:hidden pointer-coarse:gap-5">
              {nets
                .filter((n) => n !== net && internetOf(state, n).fault)
                .map((n) => (
                  <span key={n.id} className="flex items-center gap-1 text-xs text-warning-text">
                    <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden />
                    <button
                      type="button"
                      className={cn(textLink, "text-left wrap-anywhere")}
                      onClick={() => onShow(n.id)}
                    >
                      Internet blocked in {n.name}
                    </button>
                  </span>
                ))}
            </div>
            <span id={`${id}-select`} hidden>
              {describePaths(state, net, newLinks)}
            </span>
          </div>
        )}

        {ready && !ready.down && internet.exit && (
          // it goes back into the tunnel and leaves from this peer, not from the VPS
          <span
            aria-hidden
            className={cn(
              "absolute flex size-6 -translate-1/2 items-center justify-center rounded-md bg-background",
              internet.fault && "text-warning-text",
            )}
            style={{
              left: (ready.vps.x + ready.to.internet.x - GAP) / 2,
              top: (ready.vps.y + ready.to.internet.y) / 2,
            }}
          >
            <RouteIcon className="size-3.5" />
          </span>
        )}

        <div className="relative flex items-center gap-3 @2xl:col-start-3 @2xl:flex-col @2xl:gap-1.5 @2xl:pt-5.5">
          <Tile icon={ServerIcon} data-hub="" />
          <span className="text-xs font-medium">VPS</span>
        </div>
      </div>

      <ul
        aria-label={`Where traffic from ${net.name} can go`}
        className="relative grid gap-5 pl-12 @2xl:col-start-5 @2xl:pl-0"
      >
        <Goal
          id="internet"
          icon={GlobeIcon}
          name="Internet"
          dim={!internet.open && !isPublic}
          says={
            internet.fault ? (
              <span className="flex flex-wrap items-center gap-x-2 text-warning-text">
                <span className="flex items-center gap-1">
                  <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden /> {internet.text}
                </span>
                {internet.fault.peer && (
                  <button
                    type="button"
                    className={textLink}
                    onClick={() => dialogs.open({ peer: internet.fault?.peer })}
                  >
                    Edit {internet.fault.peer.name}
                  </button>
                )}
                {internet.fault.settings && (
                  <button type="button" className={textLink} onClick={() => (location.hash = "settings")}>
                    Open Settings
                  </button>
                )}
              </span>
            ) : (
              <span className="flex items-center gap-1">
                {/* the same mark as on the line */}
                {internet.exit && <RouteIcon className="size-3.5 shrink-0" aria-hidden />} {internet.text}
              </span>
            )
          }
        >
          {[
            ...publicIn(state, net).map((p) => (
              <li key={p.id} className="grid gap-1 not-first:mt-1.5">
                {/* above its addresses, so that nobody takes it for those of the next peer */}
                <span>Open from the internet: {p.name}</span>
                <span className="flex flex-wrap gap-1">
                  {publicOf(p).map((address) => (
                    <Badge
                      key={address}
                      variant="public"
                      className="h-auto max-w-full font-mono wrap-anywhere whitespace-normal"
                    >
                      {address}
                    </Badge>
                  ))}
                </span>
              </li>
            )),
            // those of other networks in one line, as this one has nothing to do with them
            ...(others.length > 0
              ? [
                  <li key="others" className="wrap-anywhere text-muted-foreground not-first:mt-1.5">
                    {isPublic ? "In other networks" : "Open from the internet"}: {others.join(", ")}
                  </li>,
                ]
              : []),
          ]}
        </Goal>
        {visible.map(({ n, is }) => (
          <Goal
            key={n.id}
            id={n.id}
            icon={is === "isolated" ? UserLockIcon : NetworkIcon}
            name={n.name}
            address={n.cidr}
            onFollow={() => {
              onShow(n.id)
              // on a phone, the start of the new way may be far above
              if (places?.down) box.current?.querySelector("[data-hub]")?.scrollIntoView({ block: "center" })
            }}
            followed={n === net}
            says={
              changed(n)
                ? `${previewOf(is)}${preview?.noticed ? "" : ", but no peer would notice"}`
                : !isEmpty(state, n) || is === "none"
                  ? waits(n)
                    ? // still allowed, so the clock belongs to what it waits for
                      [
                        `${STANDING[is]}, `,
                        <ClockIcon key="clock" className="mr-1 inline size-3.5 align-[-0.2em]" aria-hidden />,
                        waits(n),
                      ]
                    : STANDING[is]
                  : n === net
                    ? "No active peers"
                    : `${STANDING[is]}, but it has no active peers`
            }
            change={changed(n)}
            dim={!gets(is) || (n === net && isEmpty(state, n))}
          >
            {sitesIn(state, n).map((p) => (
              <li key={p.id} className="flex gap-1.5">
                <HouseIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
                <span className="min-w-0">
                  <span className="sr-only">LAN behind </span>
                  {p.name} <span className="font-mono wrap-anywhere">{p.routed_subnets.join(", ")}</span>
                </span>
              </li>
            ))}
          </Goal>
        ))}
        {folds && (
          // one element for both, so that the button keeps the focus
          <Goal
            id="pile"
            icon={NetworkIcon}
            name="Not linked"
            dim
            bare={unfolded}
            says={
              <button
                type="button"
                className={textLink}
                aria-expanded={unfolded}
                onClick={() => setUnfolded(!unfolded)}
              >
                {unfolded ? "Fold unlinked networks" : `Show ${pile.length} networks`}
              </button>
            }
          />
        )}
      </ul>
    </div>
  )
}

/** Who doesn't use the internet of a network. */
function Without({ state, n, className }: { state: AppState; n: Network; className?: string }) {
  const { own, none } = withoutInternet(state, n)
  const text = cn("text-xs wrap-anywhere text-muted-foreground", className)
  return (
    <>
      {isEmpty(state, n) && <span className={text}>No active peers</span>}
      {own.length > 0 && <span className={text}>Own internet, not the VPN's: {own.map((p) => p.name).join(", ")}</span>}
      {none.length > 0 && <span className={text}>No internet: {none.map((p) => p.name).join(", ")}</span>}
    </>
  )
}

/** Something that traffic can go to. */
function Goal({
  id,
  icon,
  name,
  address,
  says,
  change,
  dim,
  bare,
  onFollow,
  followed,
  children,
}: {
  id: string
  icon: LucideIcon
  name: string
  address?: string
  says: React.ReactNode
  change?: "gained" | "lost"
  /** Connections don't get there. */
  dim: boolean
  /** Only what it says: no line leads here. */
  bare?: boolean
  /** For a network: go on from there. */
  onFollow?: () => void
  /** The one the map shows. It stays a button, which would lose the focus otherwise. */
  followed?: boolean
  children?: React.ReactNode[]
}) {
  return (
    <li className="flex min-w-0 items-start gap-3">
      <Tile
        icon={icon}
        data-to={bare ? undefined : id}
        className={cn(dim && "bg-background/45 text-muted-foreground", bare && "invisible h-0")}
      />
      <div className="grid min-w-0 gap-0.5 text-sm">
        <div className={cn("flex flex-wrap items-baseline gap-x-2", bare && "hidden")}>
          {onFollow ? (
            <button
              type="button"
              aria-label={`Follow ${name}`}
              aria-current={followed || undefined}
              onClick={onFollow}
              className={cn(
                "relative rounded-sm text-left font-medium wrap-anywhere underline-offset-4 outline-none after:absolute after:-inset-1 focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:-inset-3",
                followed ? "cursor-default" : "underline decoration-current/35 hover:decoration-current",
                dim && "text-muted-foreground",
              )}
            >
              {name}
            </button>
          ) : (
            <span className={cn("font-medium wrap-anywhere", dim && "text-muted-foreground")}>{name}</span>
          )}
          {address && <span className="font-mono text-xs text-muted-foreground">{address}</span>}
        </div>
        <div
          className={cn(
            "text-xs",
            change === "gained"
              ? "text-success-text"
              : change === "lost"
                ? "text-warning-text"
                : dim
                  ? "text-muted-foreground"
                  : "text-foreground",
          )}
        >
          {says}
        </div>
        {!!children?.length && (
          <ul className={cn("mt-1 grid gap-1 text-xs", dim && id !== "internet" && "text-muted-foreground")}>
            {children}
          </ul>
        )}
      </div>
    </li>
  )
}
