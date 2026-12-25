import * as React from "react"
import {
  Building2Icon,
  CheckIcon,
  ChevronDownIcon,
  CircleIcon,
  GlobeIcon,
  HouseIcon,
  PlusIcon,
  RouterIcon,
  ServerIcon,
  type LucideIcon,
} from "lucide-react"

import { usePeerDialogs } from "@/components/peer-dialog"
import { peerState, StatusDot, type PeerTone } from "@/components/peer-status"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle, type CardTone } from "@/components/ui/card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { type AppState, type Peer, type Status, useStatus } from "@/lib/api"
import { bridges, bridgeSetup, comboSetup, homeSetup, type Setup } from "@/lib/scenarios"
import type { NetworkTemplateId } from "@/lib/templates"
import { cn } from "@/lib/utils"

// The common setups, each drawn as a small map with the peers that are there. What is missing is a
// dashed slot to click, and a line turns solid once its peer has connected.

// ----------------------------------------------------------------------------- the map

/** Row height, and the width of the wires between the peers and the VPS. */
const ROW = 48
const WIRES = 44
/** Peers drawn before the rest is only counted. */
const MOST = 3

interface Slot {
  icon: LucideIcon
  label: string
  onClick: () => void
}

/** Peers that connected for the first time while the page was open: the moment the setup works. */
function useArrivals(peers: Peer[], status?: Status): Set<string> {
  const [arrived, setArrived] = React.useState<Set<string>>(new Set())
  const before = React.useRef<Set<string> | null>(null)
  React.useEffect(() => {
    if (!status) return
    const known = new Set(peers.filter((p) => connectedIn(status)(p)).map((p) => p.id))
    const fresh = before.current ? [...known].filter((id) => !before.current!.has(id)) : []
    // once is once: turning a peer off and on again is not a first time
    before.current = new Set([...(before.current ?? []), ...known])
    if (!fresh.length) return
    setArrived((old) => new Set([...old, ...fresh]))
    // the glow is for the moment; after that the line looks like any other
    setTimeout(() => setArrived((old) => new Set([...old].filter((id) => !fresh.includes(id)))), 5000)
  }, [peers, status])
  return arrived
}

const connectedIn = (status?: Status) => (p: Peer) => ["on", "idle"].includes(peerState(p, status).tone)

const works = (t?: PeerTone) => t === "on" || t === "idle"
const quiet = (t?: PeerTone) => t === "idle" || t === "off"

const tile = "flex size-9 shrink-0 items-center justify-center rounded-lg bg-raised"

function Blueprint({
  peers,
  home,
  slots,
  internet,
  status,
  arrived,
}: {
  peers: Peer[]
  home?: Peer
  slots: Slot[]
  /** Whether anyone here uses the VPS's internet. */
  internet: boolean
  status?: Status
  arrived: Set<string>
}) {
  const dialogs = usePeerDialogs()
  const shown = peers.length > MOST + 1 ? peers.slice(0, MOST) : peers
  const more = peers.length - shown.length
  const rows: { key: string; tone?: PeerTone; content: React.ReactNode }[] = [
    ...shown.map((p) => {
      const { tone, label } = peerState(p, status)
      const isHome = p.id === home?.id
      const Icon = isHome ? HouseIcon : RouterIcon
      const lans = p.routed_subnets
      const detail =
        (isHome && (p.public_ipv4_resolved || p.public_prefixes[0])) ||
        (lans.length > 1 ? `${lans.length} LANs` : lans[0]) ||
        p.address
      return {
        key: p.id,
        tone,
        content: (
          <button
            type="button"
            onClick={() => dialogs.open({ peer: p })}
            aria-label={`Edit ${p.name}, ${label.toLowerCase()}`}
            className="flex min-w-0 items-center gap-2.5 rounded-lg pr-2 text-left outline-none hover:bg-raised/60 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className={cn(tile, "relative")}>
              <Icon className="size-4.5" />
              <span className="absolute -top-1 -right-1">
                <StatusDot tone={tone} />
              </span>
              {arrived.has(p.id) && <span className="absolute inset-0 animate-arrive rounded-lg ring-2 ring-success" />}
            </span>
            <span className="grid min-w-0">
              <span className="truncate text-sm font-medium" title={p.name}>
                {p.name}
              </span>
              <span
                className="truncate font-mono text-xs text-muted-foreground"
                title={lans.length > 1 && !isHome ? lans.join(", ") : detail}
              >
                {detail}
              </span>
            </span>
          </button>
        ),
      }
    }),
    ...(more
      ? [{ key: "more", content: <span className="pl-11.5 text-sm text-muted-foreground">and {more} more</span> }]
      : []),
    ...slots.map(({ icon: Icon, label, onClick }) => ({
      key: label,
      content: (
        <button
          type="button"
          onClick={onClick}
          className="group flex min-w-0 items-center gap-2.5 rounded-lg text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="relative flex size-9 shrink-0 items-center justify-center rounded-lg border border-dashed border-foreground/50 transition-colors group-hover:border-solid group-hover:bg-primary group-hover:text-primary-foreground">
            <Icon className="size-4.5 transition-opacity group-hover:opacity-0" />
            <PlusIcon className="absolute size-4.5 opacity-0 transition-opacity group-hover:opacity-100" />
          </span>
          <span className="min-w-0 truncate underline decoration-foreground/35 underline-offset-3 group-hover:decoration-current">
            {label}
          </span>
        </button>
      ),
    })),
  ]
  const height = rows.length * ROW
  const middle = height / 2
  const wire = (i: number) => {
    const y = (i + 0.5) * ROW
    return `M4 ${y}C${WIRES / 2} ${y} ${WIRES / 2} ${middle} ${WIRES - 4} ${middle}`
  }
  return (
    <div className="flex min-h-24 items-center pb-2">
      <ul className="min-w-0 flex-1">
        {rows.map((r) => (
          <li key={r.key} className="flex items-center" style={{ height: ROW }}>
            {r.content}
            {/* carries the wire from the name to where the bends start */}
            {r.key !== "more" && (
              <span
                aria-hidden
                className={cn(
                  "-mr-1 ml-2 min-w-0 flex-1",
                  arrived.has(r.key) ? "border-t-[2.5px] border-success" : "border-t-[1.5px] border-foreground/60",
                  !works(r.tone) && "border-dashed",
                  quiet(r.tone) && "opacity-80",
                )}
              />
            )}
          </li>
        ))}
      </ul>
      <span className="relative shrink-0" style={{ width: WIRES, height }} aria-hidden>
        <svg className="absolute inset-0 size-full fill-none stroke-foreground/60" strokeWidth={1.5}>
          {rows.map((r, i) =>
            r.key === "more" ? null : (
              <path
                key={r.key}
                d={wire(i)}
                // solid once it has worked, and faint while it is quiet
                strokeDasharray={works(r.tone) ? undefined : "4 4"}
                className={cn("transition-opacity", quiet(r.tone) && "opacity-80")}
              />
            ),
          )}
          {rows.map(
            (r, i) =>
              arrived.has(r.key) && (
                <path
                  key={r.key}
                  d={wire(i)}
                  pathLength={1}
                  strokeDasharray="1 1"
                  strokeWidth={2.5}
                  className="animate-travel-line stroke-success"
                />
              ),
          )}
        </svg>
        {rows.map(
          (r, i) =>
            arrived.has(r.key) && (
              <span
                key={r.key}
                className="absolute top-0 left-0 size-2.5 animate-deliver rounded-full bg-success"
                style={{ offsetPath: `path("${wire(i)}")` }}
              />
            ),
        )}
      </span>
      <Stop icon={ServerIcon} label="VPS" />
      <svg width={24} height={16} className="shrink-0 fill-none stroke-foreground/60" strokeWidth={1.5} aria-hidden>
        <path d="M4 8H20" strokeDasharray={internet ? undefined : "4 4"} />
        {!internet && (
          <path d="M8 4L16 12M16 4L8 12" className="stroke-foreground" strokeWidth={2} strokeLinecap="round" />
        )}
      </svg>
      <Stop
        icon={GlobeIcon}
        label="Internet"
        note={internet ? undefined : "not reachable from here"}
        faint={!internet}
      />
    </div>
  )
}

function Stop({ icon: Icon, label, note, faint }: { icon: LucideIcon; label: string; note?: string; faint?: boolean }) {
  return (
    <span className="relative mr-1.5 last:mr-2">
      <span className={cn(tile, faint && "text-muted-foreground")}>
        <Icon className="size-4.5" />
      </span>
      <span className="absolute top-full left-1/2 mt-1 -translate-x-1/2 text-xs text-muted-foreground">
        {label}
        {note && <span className="sr-only"> {note}</span>}
      </span>
    </span>
  )
}

// ----------------------------------------------------------------------------- the cards

function Scenario({
  tone,
  title,
  description,
  setup,
  slots,
  internet,
  status,
  arrived,
  byHand,
  children,
}: {
  tone: CardTone
  title: string
  description: string
  setup: Setup
  slots: Slot[]
  internet: boolean
  status?: Status
  arrived: Set<string>
  /** What wgdash can't do or see: set up outside of it. */
  byHand: string
  /** Between the description and the map. */
  children?: React.ReactNode
}) {
  const dialogs = usePeerDialogs()
  const peers = setup.home ? [setup.home, ...setup.sites] : setup.sites
  const online = peers.filter((p) => peerState(p, status).tone === "on").length
  // the home router has a card of its own that says so
  const waiting = status && (setup.sites.length ? setup.sites : peers).find((p) => peerState(p, status).tone === "new")
  return (
    <Card tone={tone} className="gap-4">
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <CardTitle>{title}</CardTitle>
          {setup.done && (
            <Badge variant={online === peers.length ? "success" : "warning"} role="status" className="-my-0.5">
              {online === peers.length ? <CheckIcon /> : null}
              {peers.length === 1 ? (online ? "online" : "offline") : `${online} of ${peers.length} online`}
            </Badge>
          )}
        </div>
        {/* what it is for is known once it is there */}
        {!setup.done && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-4">
        {children}
        <Blueprint
          peers={peers}
          home={setup.home}
          slots={slots}
          internet={internet}
          status={status}
          arrived={arrived}
        />
        {/* open while there is something to do, out of the way after that */}
        <details key={`${setup.done}`} open={!setup.done} className="group mt-auto text-sm">
          <summary className="flex min-h-6 w-fit cursor-pointer list-none items-center gap-1.5 rounded-md font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            {setup.done
              ? "How it is set up"
              : `${setup.steps.filter((s) => s.done).length} of ${setup.steps.length} steps done`}
            <ChevronDownIcon className="size-4 text-muted-foreground transition-transform group-open:rotate-180" />
          </summary>
          {setup.done && <p className="mt-2 text-muted-foreground">{description}</p>}
          <ul className="mt-2 grid gap-1.5">
            {setup.steps.map((s) => (
              <li key={s.text} className={cn("flex gap-2", s.done && "text-muted-foreground")}>
                {s.done ? (
                  <CheckIcon className="mt-0.5 size-4 shrink-0 text-success-text" aria-label="Done:" />
                ) : (
                  <CircleIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-label="To do:" />
                )}
                <span className="min-w-0 wrap-anywhere">{s.text}</span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-muted-foreground">{byHand}</p>
        </details>
        {waiting && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-sunk py-2 pr-2 pl-3 text-sm">
            <span className="min-w-0 wrap-anywhere">
              <span className="font-medium">{waiting.name}</span> has not connected yet.
            </span>
            <Button size="sm" variant="outline" onClick={() => dialogs.showConfig(waiting.id)}>
              Show config
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

export function Scenarios({ state, onNewNetwork }: { state: AppState; onNewNetwork: (t: NetworkTemplateId) => void }) {
  const dialogs = usePeerDialogs()
  const { data: status } = useStatus(true)
  const arrived = useArrivals(state.peers, status)
  const connected = connectedIn(status)
  const [picked, setPicked] = React.useState<string>()
  const home = homeSetup(state, connected)
  const bridge = bridgeSetup(state, connected, picked)
  const combo = comboSetup(state, connected)
  const privates = bridges(state)

  const add = (template: "home" | "site", networkId: string) => () => dialogs.open({ template, networkId })
  const newNetwork = (label: string, t: NetworkTemplateId): Slot => ({
    icon: ServerIcon,
    label,
    onClick: () => onNewNetwork(t),
  })
  // only one peer can hold the VPS's public IPv4
  const homeSlot = (s: Setup): Slot[] =>
    s.home?.public_ipv4 ? [] : [{ icon: HouseIcon, label: "Add home router", onClick: add("home", s.network!.id) }]
  const siteSlot = (s: Setup): Slot => ({
    icon: Building2Icon,
    label: "Add a site",
    onClick: add("site", s.network!.id),
  })
  const live = { status, arrived }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 lg:grid-cols-[repeat(3,minmax(0,1fr))]">
      <Scenario
        {...live}
        tone="peach"
        title="Home router with a static IP"
        description="Your home router takes over the VPS's public IPv4 – every port – and gets a routed public IPv6 prefix. Real client IPs, no IPv6 NAT."
        setup={home}
        slots={home.network ? homeSlot(home) : [newNetwork("Create a network", "access")]}
        internet
        byHand="By hand: hand the IPv6 prefix on to your LAN, and allow the ports in your provider's firewall."
      />
      <Scenario
        {...live}
        tone="mint"
        title="Bridge LANs, no internet"
        description="Two or more sites reach each other's LANs through the VPS. Nothing in the bridge reaches the internet."
        setup={bridge}
        slots={bridge.network ? [siteSlot(bridge)] : [newNetwork("Create a private network", "bridge")]}
        internet={false}
        byHand="By hand: run the config on each site's router. If that router is also the LAN's own router, choose Routed in the peer's details."
      >
        {privates.length > 1 && (
          <Select value={bridge.network!.id} onValueChange={setPicked}>
            <SelectTrigger size="sm" aria-label="Private network" className="max-w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {privates.map((n) => (
                <SelectItem key={n.id} value={n.id}>
                  {n.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </Scenario>
      <Scenario
        {...live}
        tone="sky"
        title="Combination"
        description="A home router with the static IP plus bridged sites. The sites reach the home LAN and its public prefix, but not the internet."
        setup={combo}
        slots={combo.network ? [...homeSlot(combo), siteSlot(combo)] : [newNetwork("Create a network", "access")]}
        internet
        byHand="Only the home router uses the VPS's internet. Sites can also stay in a private network that is linked to this one under Routing."
      />
    </div>
  )
}
