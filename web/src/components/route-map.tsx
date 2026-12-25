import * as React from "react"
import {
  BanIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleHelpIcon,
  CornerDownRightIcon,
  GlobeIcon,
  MonitorSmartphoneIcon,
  NetworkIcon,
  ReplyIcon,
  RouterIcon,
  ServerIcon,
  ShieldXIcon,
  UnlinkIcon,
  UserLockIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react"

import { Input } from "@/components/ui/input"
import type { AppState } from "@/lib/api"
import { type From, lookUp, type Routes, trace, type Trace, type Traffic } from "@/lib/peer-traffic"
import { isInside, isPrefix } from "@/lib/prefix"
import { cn } from "@/lib/utils"
import { verdict } from "@/lib/verdict"

// The map on the peer form: this peer, the tunnel to the VPS, and from there a line to every group of
// networks, by what the peer can do there. When a setting changes, the lines move to their new way.
// An address typed below is followed along those lines to where it ends up.

type Kind = keyof Routes

/** What a line to a group means. `mark` sits on the line: the way connections go, or that they don't. */
const GROUPS: Record<Kind, { title: string; icon: LucideIcon; mark: Mark; dead?: boolean }> = {
  open: { title: "Can connect", icon: NetworkIcon, mark: "forth" },
  replies: { title: "Can only reply", icon: ReplyIcon, mark: "back" },
  isolated: { title: "Only the VPS answers", icon: UserLockIcon, mark: "stop" },
  unlinked: { title: "Network not linked", icon: UnlinkIcon, mark: "stop", dead: true },
  unknown: { title: "No other peer has this", icon: CircleHelpIcon, mark: "stop", dead: true },
  blocked: { title: "No internet via VPN", icon: ShieldXIcon, mark: "stop", dead: true },
  refused: { title: "Leaves this network out", icon: BanIcon, mark: "forth", dead: true },
  no6: { title: "No IPv6 address here", icon: BanIcon, mark: "stop", dead: true },
}

// ----------------------------------------------------------------------------- lines

type Mark = "forth" | "back" | "stop"
interface Line {
  /** Start point, then three points for every curve. */
  at: number[]
  mark: Mark
  dashed?: boolean
  dead?: boolean
}

const toPath = (at: number[]) => {
  const curves = []
  for (let i = 2; i < at.length; i += 6) curves.push(`C${at.slice(i, i + 6).join(" ")}`)
  return `M${at[0]} ${at[1]}${curves.join("")}`
}

/** A point on the last curve of a line, and which way the line runs there. */
function pointOn(at: number[], t: number) {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = at.slice(-8)
  const u = 1 - t
  const mix = (a: number, b: number, c: number, d: number) =>
    u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d
  const slope = (a: number, b: number, c: number, d: number) => u * u * (b - a) + 2 * u * t * (c - b) + t * t * (d - c)
  const angle = Math.atan2(slope(y0, y1, y2, y3), slope(x0, x1, x2, x3))
  return { x: mix(x0, x1, x2, x3), y: mix(y0, y1, y2, y3), angle: (angle * 180) / Math.PI }
}

const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches

/**
 * Moves lines from where they are to where they should be when `scene` changes. Any other change, a
 * window that gets narrower for example, is followed at once. Undefined while there is nothing to draw.
 */
function useMoving(target: Record<string, Line> | null, scene: string) {
  const [shown, setShown] = React.useState(target)
  const [moving, setMoving] = React.useState(false)
  const now = React.useRef(target)
  const last = React.useRef(scene)
  const goal = JSON.stringify(target)
  React.useLayoutEffect(() => {
    const show = (lines: typeof target, busy: boolean) => {
      now.current = lines
      setShown(lines)
      setMoving(busy)
    }
    const from = now.current
    const changed = last.current !== scene
    last.current = scene
    if (!target || !from || !changed || calm() || document.hidden) return show(target, false)
    const MS = 450
    const start = performance.now()
    let frame = 0
    const step = () => {
      const t = Math.min(1, (performance.now() - start) / MS)
      if (t === 1) return show(target, false)
      const eased = 1 - (1 - t) ** 4
      const lines: Record<string, Line> = {}
      for (const [key, line] of Object.entries(target)) {
        // a new line grows out of the point where it starts
        const old = from[key]?.at.length === line.at.length ? from[key].at : line.at.map((_, i) => line.at[i % 2])
        lines[key] = { ...line, at: line.at.map((v, i) => old[i] + (v - old[i]) * eased) }
      }
      show(lines, true)
      frame = requestAnimationFrame(step)
    }
    step()
    // a tab in the background gets no frames
    const end = setTimeout(() => show(target, false), MS + 150)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(end)
    }
    // goal stands for target, which is a new object every time
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goal, scene])
  return { lines: shown, moving }
}

/** Half a tile, and the gap a line keeps from it. */
const R = 18
const GAP = 5
/** How far before a turn a line that runs down starts to bend. */
const BEND = 14

interface Spot {
  x: number
  y: number
}
interface Places {
  peer: Spot
  /** Where the peer's name ends, so a line can leave below it. */
  below: number
  vps: Spot
  ends: Record<string, Spot>
}

/** The lines between the tiles. On a phone the way runs down, with the groups to the right of it. */
function draw({ peer, below, vps, ends }: Places, groups: Kind[], internet: Traffic["internet"]) {
  const down = Math.abs(vps.x - peer.x) < R
  const lines: Record<string, Line> = {}
  // straight on, then a bend: the same size for a group far down as for the first one
  const straight = (from: number[], x: number, y: number) => [...from, x, y, x, y]
  const branch = (to: Spot) => {
    const end = to.x - R - GAP
    const edge = down ? [vps.x, vps.y + R] : [vps.x + R, vps.y]
    if (down) return [...straight(edge, vps.x, to.y - BEND), vps.x, to.y, vps.x, to.y, end, to.y]
    const mid = (vps.x + R + end) / 2
    return [...straight(edge, edge[0], edge[1]), mid, vps.y, mid, to.y, end, to.y]
  }
  for (const kind of groups) {
    if (!ends[kind]) continue
    const { mark, dead } = GROUPS[kind]
    lines[kind] = {
      at: [vps.x, vps.y, ...branch(ends[kind])],
      mark,
      dead,
      dashed: mark === "stop",
    }
  }
  const net = ends.internet
  if (net) {
    // both ways have the same number of points, so one can turn into the other
    const through = (y: number) => {
      const third = [(vps.x - peer.x) / 3, (vps.y - peer.y) / 3]
      const start = [peer.x, peer.y, peer.x + third[0], peer.y + third[1], vps.x - third[0], vps.y - third[1]]
      return [...start, vps.x, vps.y, ...branch({ x: net.x, y })]
    }
    const around = (y: number) => {
      const end = net.x - R - GAP
      if (down) {
        const gutter = peer.x - R - 14
        const turn = [gutter, peer.y, gutter, peer.y + 10, gutter, vps.y]
        const bend = [gutter, y, gutter, y, end, y]
        return [peer.x - R - 2, peer.y, ...turn, ...straight([gutter, vps.y], gutter, y - BEND), ...bend]
      }
      const mid = (vps.x + R + end) / 2
      const turn = [peer.x, y, peer.x + 24, y, vps.x, y]
      return [peer.x, below + 4, ...turn, ...straight([vps.x, y], mid, y), mid, y, mid, y, end, y]
    }
    const six = internet === "v6" || internet === "v6blocked"
    const blocked = internet === "blocked" || internet === "v6blocked"
    if (internet === "own") lines.internet = { at: around(net.y), mark: "forth", dashed: true }
    else
      lines.internet = {
        at: through(six ? net.y - 5 : net.y),
        mark: blocked ? "stop" : "forth",
        dead: blocked,
        dashed: blocked,
      }
    if (six) lines.ipv4 = { at: around(net.y + 5), mark: "forth", dashed: true }
  }
  return lines
}

function LineMark({ line, down }: { line: Line; down: boolean }) {
  const { x, y, angle } = pointOn(line.at, down ? 0.75 : 0.5)
  return (
    <g
      transform={`translate(${x} ${y}) rotate(${line.mark === "back" ? angle + 180 : line.mark === "stop" ? 0 : angle})`}
      className={line.dead ? "text-warning-text" : "text-foreground"}
    >
      {line.mark === "stop" ? (
        <path d="M-4 -4L4 4M4 -4L-4 4" className="stroke-current" strokeWidth={2} strokeLinecap="round" />
      ) : (
        <path
          d="M-3 -4.5L2 0L-3 4.5"
          className="fill-none stroke-current"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </g>
  )
}

// ----------------------------------------------------------------------------- tiles

function Tile({
  icon: Icon,
  lit,
  drops,
  className,
  ...props
}: {
  icon: LucideIcon
  /** Set when the tested address ends here. A new value plays the arrival again. */
  lit?: string | false
  /** The same, for one that gets this far and is dropped. */
  drops?: string | false
} & React.ComponentProps<"span">) {
  return (
    <span
      className={cn(
        // opaque, because lines run behind it
        "relative flex size-9 shrink-0 items-center justify-center rounded-lg bg-background",
        className,
      )}
      {...props}
    >
      <Icon className="size-4.5" />
      {lit && <span key={lit} className="absolute inset-0 animate-arrive rounded-lg ring-2 ring-nav" />}
      {drops && (
        <span
          key={drops}
          className="absolute -top-1.5 -right-1.5 flex size-4.5 animate-arrive items-center justify-center rounded-full bg-warning-text text-background"
        >
          <XIcon className="size-3" strokeWidth={3} />
        </span>
      )}
    </span>
  )
}

/** The networks of one owner: a VPN network, or the LANs behind a peer. */
interface Owner {
  name?: string
  lan?: boolean
  nets: string[]
}

function ownersOf(list: string[], { networks, peers }: AppState): Owner[] {
  const owners = new Map<string, Owner>()
  for (const net of list) {
    const network = networks.find((n) => isInside(net, [n.cidr, n.cidr6].filter(Boolean)))
    const peer = peers.find((p) => isInside(net, [...p.routed_subnets, ...p.public_prefixes]))
    const [key, owner] = peer
      ? [peer.id, { name: peer.name, lan: true }]
      : network
        ? [network.id, { name: network.name }]
        : [net, {}]
    const known = owners.get(key)
    if (known) known.nets.push(net)
    else owners.set(key, { ...owner, nets: [net] })
  }
  return [...owners.values()]
}

/** More than this many rows in a group, and the rest folds away. */
const FEW = 6
// as wide as the column, so a name and its network share a line whenever they fit
const row =
  "-mx-1 flex min-h-6 w-[calc(100%+0.5rem)] flex-wrap items-center gap-x-1.5 rounded-sm px-1 text-left text-xs outline-none hover:bg-background/70 focus-visible:ring-2 focus-visible:ring-ring"

/** A network that can be clicked to test it. */
function Net({ net, name, hit, onTest }: { net: string; name?: string; hit: boolean; onTest: (net: string) => void }) {
  return (
    <button
      type="button"
      title="Test this network"
      aria-label={`Test ${name ? `${name}, ` : ""}${net}`}
      onClick={() => onTest(net)}
      className={cn(row, hit && "bg-nav-soft hover:bg-nav-soft")}
    >
      {name && <span className="max-w-full truncate">{name}</span>}
      <span className={cn("min-w-0 font-mono wrap-anywhere", hit ? "text-foreground" : "text-muted-foreground")}>
        {net}
      </span>
    </button>
  )
}

function Networks({
  owners,
  tested,
  onTest,
  ...props
}: {
  owners: Owner[]
  tested?: string
  onTest: (net: string) => void
  "aria-labelledby": string
}) {
  const [all, setAll] = React.useState(false)
  const [open, setOpen] = React.useState<string[]>([])
  const hit = (net: string) => !!tested && isInside(tested, [net])
  const folded = !all && owners.length > FEW + 1
  // the row of the tested address shows even when the rest is folded
  const visible = folded ? owners.filter((o, i) => i < FEW || o.nets.some(hit)) : owners
  return (
    <>
      <ul className="grid" {...props}>
        {visible.map((o) => {
          const key = o.nets[0]
          if (o.nets.length === 1)
            return (
              <li key={key} className="min-w-0">
                <Net net={key} name={o.name} hit={hit(key)} onTest={onTest} />
              </li>
            )
          const shown = open.includes(key)
          const nets = shown ? o.nets : o.nets.filter(hit)
          return (
            <li key={key} className="min-w-0">
              <button
                type="button"
                aria-expanded={shown}
                onClick={() => setOpen(shown ? open.filter((k) => k !== key) : [...open, key])}
                className={cn(row, "group/owner")}
              >
                <span className="max-w-full truncate">{o.name}</span>
                <span className="flex items-center text-muted-foreground">
                  {o.nets.length} {o.lan ? "LANs" : "ranges"}
                  <ChevronDownIcon className="size-3.5 transition-transform group-aria-expanded/owner:rotate-180" />
                </span>
              </button>
              {nets.length > 0 && (
                <ul className="grid pl-3" aria-label={o.lan ? `LANs behind ${o.name}` : o.name}>
                  {nets.map((net) => (
                    <li key={net} className="min-w-0">
                      <Net net={net} hit={hit(net)} onTest={onTest} />
                    </li>
                  ))}
                </ul>
              )}
            </li>
          )
        })}
      </ul>
      {owners.length > FEW + 1 && (
        <button
          type="button"
          className="flex min-h-6 w-fit items-center link text-xs"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? "Show fewer" : `Show ${owners.length - visible.length} more`}
        </button>
      )}
    </>
  )
}

// ----------------------------------------------------------------------------- the map

export function RouteMap({
  state,
  from,
  name,
  off,
  router,
  traffic: { routes, internet },
  exit,
  typo,
}: {
  state: AppState
  /** This peer, with the settings in the form. */
  from: From
  name: string
  /** This peer is turned off. */
  off?: boolean
  /** Whether a LAN sits behind this peer. */
  router: boolean
  traffic: Traffic
  /** Name of the exit peer, when the network's internet leaves there. */
  exit?: string
  /** There is something in the AllowedIPs field, but no network yet. */
  typo?: boolean
}) {
  const id = React.useId()
  const me = name.trim() || "This peer"
  const groups = (Object.keys(GROUPS) as Kind[]).filter((kind) => routes[kind].length)
  const net = state.networks.find((n) => n.id === from.networkId)
  const used = groups.length > 0 || internet !== "own"

  // ---- the address test
  const [text, setText] = React.useState("")
  const [entry, setEntry] = React.useState("")
  // testing the same address again plays its way again
  const [run, setRun] = React.useState(0)
  // set by Enter: from then on, whatever is there gets an answer
  const [asked, setAsked] = React.useState(false)
  const testNow = (value: string) => {
    setText(value)
    setAsked(true)
    setEntry(value.trim())
    setRun((n) => n + 1)
  }
  React.useEffect(() => {
    // an address is often valid before it is finished: 10.0.5.2 on the way to 10.0.5.20
    const t = setTimeout(() => setEntry(text.trim()), text.trim() ? 600 : 0)
    return () => clearTimeout(t)
  }, [text])
  const names = [...state.peers.filter((p) => p.id !== from.id), ...state.networks]
  const tested = (entry && lookUp(state, entry)) || ""
  const test = tested
    ? trace(
        state,
        from,
        tested,
        state.settings.wan_addrs.map((a) => a.split("/")[0]),
      )
    : undefined
  // while someone types, half an address or half a name is not a mistake yet
  const unfinished =
    !asked && (/^[\d.:a-f/]*$/i.test(entry) || names.some((n) => n.name.toLowerCase().startsWith(entry.toLowerCase())))
  const example = state.peers.find((p) => p.id !== from.id && p.enabled)
  const hint = example ? `${example.name} or ${example.address}` : "10.0.5.20"
  const problem = isPrefix(entry)
    ? "No device can have that address."
    : /^[\d.:/]+$/.test(entry)
      ? "That is not a valid address."
      : /\w\.[a-z]/i.test(entry)
        ? "Host names are not looked up here: use the IP address, or the name of a peer."
        : "No peer or network has that name."
  // A change of mode has its own announcement below the map. This one is for someone who is testing.
  const [testing, setTesting] = React.useState(false)

  // ---- where things are
  const box = React.useRef<HTMLDivElement>(null)
  const peerTile = React.useRef<HTMLSpanElement>(null)
  const peerNode = React.useRef<HTMLDivElement>(null)
  const vpsTile = React.useRef<HTMLSpanElement>(null)
  const ends = React.useRef<Record<string, HTMLSpanElement | null>>({})
  const [places, setPlaces] = React.useState<Places | null>(null)
  const measure = React.useCallback(() => {
    // offsets instead of rectangles: they ignore the dialog's opening animation
    const corner = (el: HTMLElement) => {
      let [x, y] = [0, 0]
      for (let e: HTMLElement | null = el; e && e !== box.current; e = e.offsetParent as HTMLElement | null) {
        x += e.offsetLeft
        y += e.offsetTop
      }
      return { x, y }
    }
    const middle = (el: HTMLElement) => {
      const { x, y } = corner(el)
      return { x: x + el.offsetWidth / 2, y: y + el.offsetHeight / 2 }
    }
    if (!box.current || !peerTile.current || !peerNode.current || !vpsTile.current) return
    const next: Places = {
      peer: middle(peerTile.current),
      below: corner(peerNode.current).y + peerNode.current.offsetHeight,
      vps: middle(vpsTile.current),
      ends: Object.fromEntries(Object.entries(ends.current).flatMap(([key, el]) => (el ? [[key, middle(el)]] : []))),
    }
    setPlaces((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next))
  }, [])
  // anything may have moved a tile: a longer name, a list that opened, a group that is new
  React.useLayoutEffect(measure)
  React.useEffect(() => {
    const ro = new ResizeObserver(measure)
    ro.observe(box.current!)
    return () => ro.disconnect()
  }, [measure])

  const target = places && groups.every((g) => places.ends[g]) ? draw(places, groups, internet) : null
  const scene = [from.networkId, internet, ...groups].join()
  const { lines, moving } = useMoving(target, scene)
  const down = !!places && Math.abs(places.vps.x - places.peer.x) < R

  // ---- the way of the tested address
  const stops = test && ["replies", "isolated", "unlinked", "unknown", "blocked", "no6"].includes(test.way)
  // the line past the tunnel, if there is one
  const around = internet === "own" ? "internet" : internet.startsWith("v6") ? "ipv4" : undefined
  const outside = test?.way === "own" && test.internet && !(tested.includes(":") && around === "ipv4") && around
  const listedIn = (net?: string) => !!net && groups.find((g) => routes[g].some((r) => isInside(net, [r])))
  const arrives =
    test?.way === "open"
      ? // the group that lists it, or the peer that has it, or the internet through the tunnel
        (test.peer && !test.behind && listedIn(test.peer.address)) ||
        listedIn(tested) ||
        listedIn(test.peer?.address) ||
        (test.internet && internet !== "own" && "internet")
      : outside && "internet"
  // an exit peer may know the way to an address that is not on the map
  const atVps = test?.way === "vps" || (test?.way === "open" && !arrives)
  // it gets to the other side, where nobody takes it
  const dropped = test?.way === "open" && (test.refused || test.peer?.enabled === false)
  const way = (() => {
    if (!test || !places || !target || moving || off) return
    if (outside) return target[outside]?.at
    const { peer: a, vps: b } = places
    const trunk = [a.x, a.y, a.x, a.y, b.x, b.y, b.x, b.y]
    if (atVps || stops) return trunk
    const last = test.way === "open" && arrives && target[arrives]
    return last ? [...trunk, ...last.at.slice(arrives === "internet" ? 8 : 2)] : undefined
  })()
  const wayPath = way && toPath(way)
  const travel = `${wayPath}-${tested}-${run}`
  const lit = wayPath && travel
  // what never leaves the device ends where it starts
  const stays = !!test && !moving && (off || (!wayPath && test.way !== "mixed")) && travel

  const inTunnel = exit ? `through the tunnel, out at ${exit}` : "through the tunnel"
  const label = "text-xs text-muted-foreground"

  return (
    <div
      className="grid gap-3 rounded-lg bg-sunk p-3"
      onFocus={() => setTesting(true)}
      onBlur={() => setTesting(false)}
    >
      <div
        ref={box}
        role="group"
        aria-label={`Where the traffic of ${me} goes`}
        className="relative grid gap-3 sm:grid-cols-[1fr_4.5rem_15.5rem] sm:gap-x-0"
      >
        <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-visible">
          {places && (
            <g className={cn("transition-opacity duration-300", (!used || off) && "opacity-50")}>
              {/* the tunnel is a pipe that the traffic runs in */}
              <line
                x1={places.peer.x + (down ? 0 : R + 13)}
                y1={places.peer.y + (down ? R + 13 : 0)}
                x2={places.vps.x - (down ? 0 : R + 13)}
                y2={places.vps.y - (down ? R + 13 : 0)}
                className="stroke-background"
                strokeWidth={16}
                strokeLinecap="round"
              />
              {used && (
                <line
                  x1={places.peer.x + (down ? 0 : R + GAP)}
                  y1={places.peer.y + (down ? R + GAP : 0)}
                  x2={places.vps.x - (down ? 0 : R + GAP)}
                  y2={places.vps.y - (down ? R + GAP : 0)}
                  className="stroke-foreground/60"
                  strokeWidth={1.5}
                />
              )}
            </g>
          )}
          {lines &&
            Object.entries(lines).map(([key, line]) => (
              // a tunnel that is off carries nothing, only the way around it is real
              <g key={key} className={cn(off && key !== around && "opacity-40")}>
                <path
                  d={toPath(line.at)}
                  className={cn("fill-none", line.dead ? "stroke-warning-text/70" : "stroke-foreground/60")}
                  strokeWidth={1.5}
                  strokeDasharray={line.dashed ? "4 4" : undefined}
                />
                <LineMark line={line} down={down} />
              </g>
            ))}
          {lit && (
            <path
              key={travel}
              d={wayPath}
              pathLength={1}
              className="animate-travel-line fill-none stroke-nav"
              strokeWidth={2.5}
              strokeDasharray="1 1"
            />
          )}
        </svg>
        {lit && (
          <span
            aria-hidden
            key={travel}
            className="pointer-events-none absolute top-0 left-0 size-2.5 animate-travel rounded-full bg-nav ring-3 ring-nav/25"
            style={{ offsetPath: `path("${wayPath}")` }}
          />
        )}

        <div className="relative flex min-w-0 self-center max-sm:flex-col max-sm:gap-9 max-sm:pl-5 sm:items-start sm:justify-between">
          <Stop nodeRef={peerNode} name={me} address={from.address}>
            <Tile
              ref={peerTile}
              icon={router ? RouterIcon : MonitorSmartphoneIcon}
              lit={stays}
              className="[&>span]:[animation-delay:0ms]"
            />
          </Stop>
          <Stop name="VPS" address={net?.server_ip}>
            <Tile ref={vpsTile} icon={ServerIcon} lit={atVps && lit} drops={stops && lit} />
          </Stop>
          {places && (
            <span
              className={cn(label, "absolute whitespace-nowrap", !down && "-translate-x-1/2")}
              style={
                down
                  ? { left: places.peer.x + 18, top: (places.peer.y + places.vps.y) / 2 - 8 }
                  : { left: (places.peer.x + places.vps.x) / 2, top: -9 }
              }
            >
              {off ? "turned off" : used ? "tunnel" : "unused tunnel"}
            </span>
          )}
        </div>

        <div className="grid content-center gap-3 max-sm:pl-16 sm:col-start-3">
          {groups.map((kind) => {
            const { title, icon, dead } = GROUPS[kind]
            return (
              <End
                key={kind}
                id={`${id}-${kind}`}
                title={title}
                tile={
                  <Tile
                    ref={(el) => {
                      ends.current[kind] = el
                      return () => {
                        ends.current[kind] = null
                      }
                    }}
                    icon={icon}
                    className={cn(dead && "text-warning-text")}
                    lit={arrives === kind && !dropped && lit}
                    drops={arrives === kind && dropped && lit}
                  />
                }
              >
                <Networks
                  aria-labelledby={`${id}-${kind}`}
                  owners={ownersOf(routes[kind], state)}
                  tested={test && tested}
                  onTest={testNow}
                />
              </End>
            )
          })}
          {!groups.length && internet === "own" && (
            <p className={cn(label, "text-balance")}>
              {typo ? "No valid network in AllowedIPs yet" : "Your AllowedIPs are empty"}, so nothing uses the tunnel.
            </p>
          )}
        </div>

        <div className="max-sm:pl-16 sm:col-start-3">
          <End
            title="Internet"
            tile={
              <Tile
                ref={(el) => {
                  ends.current.internet = el
                }}
                icon={internet.endsWith("blocked") ? ShieldXIcon : GlobeIcon}
                className={cn(internet.endsWith("blocked") && "text-warning-text")}
                lit={arrives === "internet" && lit}
              />
            }
          >
            <p className={cn(label, internet.endsWith("blocked") && "text-warning-text")}>
              {
                {
                  own: "over its own connection",
                  vpn: inTunnel,
                  v6: `IPv6 ${inTunnel}, IPv4 over its own connection`,
                  blocked: "the VPS lets nothing out",
                  v6blocked: "IPv6 stops at the VPS, IPv4 over its own connection",
                }[internet]
              }
            </p>
          </End>
        </div>
      </div>

      <div className="grid gap-x-3 gap-y-1.5 border-t border-foreground/10 pt-3 sm:grid-cols-[auto_1fr] sm:items-center">
        <label htmlFor={`${id}-test`} className="text-xs font-medium">
          Test an address
        </label>
        <Input
          id={`${id}-test`}
          className="sm:max-w-64 md:text-xs"
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            setAsked(false)
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return
            // Enter would save the peer
            e.preventDefault()
            testNow(text)
          }}
          placeholder={`e.g. ${hint}`}
          list={`${id}-names`}
          aria-describedby={`${id}-verdict`}
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
        />
        <datalist id={`${id}-names`}>
          {names.map((n) => (
            <option key={n.id} value={n.name}>
              {"address" in n ? n.address : n.cidr}
            </option>
          ))}
        </datalist>
        <p
          id={`${id}-verdict`}
          aria-live={testing ? "polite" : "off"}
          className="flex min-w-0 gap-1.5 text-sm text-muted-foreground sm:col-span-2"
        >
          {test ? (
            <>
              <Verdict test={test} off={off} />
              <span className="min-w-0 wrap-anywhere text-foreground">
                {verdict(test, {
                  me,
                  off,
                  exit,
                  custom: from.routing === "custom",
                  single: !tested.includes("/"),
                })}
              </span>
            </>
          ) : entry && !unfinished ? (
            <span className="min-w-0 wrap-anywhere">
              {problem} Try {hint}.
            </span>
          ) : (
            "See where it goes with the settings above, before you save them. Or click a network."
          )}
        </p>
      </div>
    </div>
  )
}

function Verdict({ test: { way, refused, peer }, off }: { test: Trace; off?: boolean }) {
  const [Icon, tone] = ["own", "self", "behind", "mixed"].includes(way)
    ? [CornerDownRightIcon, "text-muted-foreground"]
    : ["open", "vps"].includes(way) && !off && !refused && peer?.enabled !== false
      ? [CheckIcon, "text-success-text"]
      : [XIcon, "text-warning-text"]
  return <Icon className={cn("mt-0.5 size-3.5 shrink-0", tone)} strokeWidth={2.5} />
}

/** A tile with its name: beside it on a phone, below it otherwise. */
function Stop({
  nodeRef,
  name,
  address,
  children,
}: {
  nodeRef?: React.Ref<HTMLDivElement>
  name: string
  address?: string
  children: React.ReactNode
}) {
  return (
    <div ref={nodeRef} className="flex min-w-0 items-center gap-2.5 sm:w-24 sm:flex-col sm:gap-1.5 sm:text-center">
      {children}
      <span className="grid min-w-0 sm:w-full">
        <span className="line-clamp-2 text-xs font-medium wrap-anywhere" title={name}>
          {name}
        </span>
        {address && <span className="font-mono text-xs wrap-anywhere text-muted-foreground">{address}</span>}
      </span>
    </div>
  )
}

/** Where a line ends: a tile with a title and what is there. */
function End({
  id,
  tile,
  title,
  children,
}: {
  id?: string
  tile: React.ReactNode
  title: string
  children: React.ReactNode
}) {
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      {tile}
      <div className="grid min-w-0 flex-1 pt-0.5">
        <span id={id} className="text-xs font-semibold">
          {title}
        </span>
        {children}
      </div>
    </div>
  )
}
