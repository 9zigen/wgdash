import * as React from "react"
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CornerDownRightIcon,
  GlobeIcon,
  MonitorIcon,
  MonitorSmartphoneIcon,
  NetworkIcon,
  RouterIcon,
  ShieldXIcon,
  type LucideIcon,
} from "lucide-react"

import type { AppState, Peer, Routing } from "@/lib/api"
import { lanClosed, type Traffic, visitorFor } from "@/lib/peer-traffic"
import { cn } from "@/lib/utils"

// Small pictures for the peer form: what a choice does to the traffic, with the real names and
// addresses. They run left to right, and top to bottom on a phone.

const shorten = (list: string[]) =>
  list.length > 3 ? `${list.slice(0, 2).join(", ")} +${list.length - 2}\u00a0more` : list.join(", ")

function Tile({ icon: Icon, className }: { icon: LucideIcon; className?: string }) {
  return (
    <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-lg bg-raised", className)}>
      <Icon className="size-4.5" />
    </span>
  )
}

function Node({ icon, name, address }: { icon: LucideIcon; name: string; address?: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 sm:w-28 sm:flex-col sm:gap-1.5 sm:text-center">
      <Tile icon={icon} />
      <span className="grid min-w-0 sm:w-full">
        <span className="line-clamp-2 text-xs font-medium wrap-anywhere" title={name}>
          {name}
        </span>
        {address && (
          <span className="font-mono text-[11px] leading-4 wrap-anywhere text-muted-foreground">{address}</span>
        )}
      </span>
    </div>
  )
}

/**
 * An arrow with its label above the line. Dashed is for what stays outside the tunnel. On a phone, a
 * branch turns off to the right, so two of them don't read as one chain.
 */
function Arrow({
  children,
  back,
  dashed,
  branch,
}: {
  children: React.ReactNode
  back?: boolean
  dashed?: boolean
  branch?: boolean
}) {
  const Down = branch ? CornerDownRightIcon : back ? ArrowUpIcon : ArrowDownIcon
  return (
    <div className="flex min-w-0 items-center gap-2 sm:flex-col sm:gap-1">
      <Down className="size-3.5 shrink-0 text-muted-foreground sm:hidden" />
      <span className="max-w-full min-w-0 text-[11px] leading-4 text-balance text-muted-foreground sm:text-center">
        {children}
      </span>
      <span className="hidden w-full items-center text-muted-foreground sm:flex">
        {back && <ArrowLeftIcon className="-mr-1 size-3.5 shrink-0" />}
        <span className={cn("flex-1 border-t border-current", dashed && "border-dashed")} />
        {!back && <ArrowRightIcon className="-ml-1 size-3.5 shrink-0" />}
      </span>
    </div>
  )
}

/** Shown instead of a picture when nobody gets through. */
function Closed({ title, className, children }: { title: string; className?: string; children: React.ReactNode }) {
  return (
    <div role="status" className={cn("flex items-center gap-3 rounded-lg bg-sunk p-3", className)}>
      <Tile icon={ShieldXIcon} className="text-warning-text" />
      <p className="text-xs leading-relaxed">
        <span className="font-medium">{title}</span> {children}
      </p>
    </div>
  )
}

function Diagram({ label, className, children }: { label: string; className: string; children: React.ReactNode }) {
  return (
    <div role="img" aria-label={label} className={cn("grid gap-2 rounded-lg bg-sunk p-3 sm:items-center", className)}>
      {children}
    </div>
  )
}

// ----------------------------------------------------------------------------- LAN behind this peer

/** The way to a LAN device and back: whose address the device sees, and so where it sends its reply. */
export function LanDiagram({
  state,
  networkId,
  peer,
  name,
  subnets,
  nat: masquerade,
  accepts,
}: {
  state: AppState
  networkId: string
  peer?: Peer
  name: string
  subnets: string[]
  nat: boolean
  /** The gateway's AllowedIPs, when they are typed by hand. */
  accepts?: string[]
}) {
  const visitor = visitorFor(state, networkId, peer?.id, accepts)
  // the config of an exit peer translates its own network in any mode, for the way to the internet
  const nat = masquerade || (!!peer?.is_exit && visitor?.peer.network_id === networkId)
  // the address changes hands when the mode is switched, but stays put when the form just opened
  const [shown, setShown] = React.useState(nat)
  const [switched, setSwitched] = React.useState(false)
  if (shown !== nat) {
    setShown(nat)
    setSwitched(true)
  }

  if (lanClosed(state, networkId)) {
    const net = state.networks.find((n) => n.id === networkId)?.name
    return (
      <Closed title="Nobody can connect to this LAN yet.">
        “{net}” isolates its peers, and no other network may connect to it. Allow one under Routing → Network links, or
        choose another network.
      </Closed>
    )
  }

  const gateway = name.trim() || "This peer"
  if (visitor && !visitor.accepted) {
    const net = state.networks.find((n) => n.id === visitor.peer.network_id)
    return (
      // as tall as the picture: it comes and goes with the routing mode, whose buttons are further down
      <Closed title={`${visitor.peer.name} can't reach this LAN.`} className="min-h-61 sm:min-h-33">
        {gateway}'s custom AllowedIPs leave out its network. Add <span className="font-mono">{net?.cidr}</span> to let
        it in.
      </Closed>
    )
  }

  const who = visitor?.peer.name ?? "VPN device"
  const from = visitor?.peer.address ?? "its VPN address"
  const seen = nat ? "this peer" : from
  const hop = "grid gap-2 pl-2.5 sm:pl-0"
  // at the gateway the address slides out of the peer it belongs to
  const swapped = (back: boolean) => (
    <span
      key={`${nat}`}
      className={cn(
        "inline-block rounded-sm text-foreground",
        nat && "bg-chip-strong px-1 font-medium",
        switched && (back ? "animate-address-back" : "animate-address"),
      )}
    >
      {seen}
    </span>
  )
  return (
    <Diagram
      label={`${who} connects through ${gateway} to a device in ${subnets.join(", ")}. The device sees ${nat ? `${gateway}'s LAN address` : from}${
        nat ? " and replies to it." : ". The reply only comes back if this peer is the LAN's router."
      }`}
      className="sm:min-h-33 sm:grid-cols-[auto_1fr_auto_1fr_auto]"
    >
      <Node
        icon={visitor?.peer.routed_subnets.length ? RouterIcon : MonitorSmartphoneIcon}
        name={who}
        address={visitor?.peer.address}
      />
      <div className={hop}>
        <Arrow>
          from <span className="text-foreground">{from}</span>
        </Arrow>
        <Arrow back>
          reply to <span className="text-foreground">{from}</span>
        </Arrow>
      </div>
      <Node icon={RouterIcon} name={gateway} address={peer?.address} />
      <div className={hop}>
        <Arrow>from {swapped(false)}</Arrow>
        <Arrow back>
          {nat ? (
            <>reply to {swapped(true)}</>
          ) : (
            <span className="text-warning-text">reply, if this peer is the LAN's router</span>
          )}
        </Arrow>
      </div>
      <Node
        icon={MonitorIcon}
        name="LAN device"
        address={subnets.length > 1 ? `${subnets[0]} +${subnets.length - 1} more` : subnets[0]}
      />
    </Diagram>
  )
}

// ----------------------------------------------------------------------------- internet & routing

/** Which traffic goes into the tunnel, and which stays on the device's own connection. */
export function RoutingDiagram({
  peer,
  name,
  router,
  routing,
  extras,
  traffic: { routes, internet },
  exit,
}: {
  peer?: Peer
  name: string
  /** Whether a LAN sits behind this peer. */
  router: boolean
  routing: Routing
  /** Whether the list holds internet addresses besides the private networks. */
  extras: boolean
  traffic: Traffic
  /** Name of the exit peer, when the network's internet leaves there. */
  exit?: string
}) {
  const through = exit ? `tunnel → VPS → ${exit}` : "tunnel → VPS"
  const way = {
    own: "its own connection",
    vpn: through,
    v6: `IPv6: ${through}. IPv4: its own connection`,
    blocked: "tunnel, but the VPS lets nothing out",
  }[internet]
  const custom = routing === "custom"
  const lines = [
    { list: routes.open, note: "" },
    { list: routes.replies, note: "can only reply" },
    { list: routes.isolated, note: "only the VPS answers" },
    { list: routes.unlinked, note: "network not linked", dead: true },
    { list: routes.unknown, note: "no other peer has this", dead: true },
    { list: routes.blocked, note: "no internet via VPN", dead: true },
  ].filter((l) => l.list.length)
  const nets = custom ? "Your AllowedIPs" : extras ? "Private networks and extras" : "Private networks"
  // everything through the tunnel already covers a Custom list that holds nothing else
  const showNets = !custom || lines.length > 0 || internet === "own"
  const lane = "pl-2.5 sm:pl-0"
  return (
    <Diagram
      label={[
        showNets &&
          (lines.length
            ? `${nets} go through the tunnel to the VPS: ${lines
                .map((l) => l.list.join(", ") + (l.note && ` (${l.note})`))
                .join("; ")}.`
            : `${nets}: none yet, so nothing uses the tunnel.`),
        `Internet: ${way}.`,
      ]
        .filter(Boolean)
        .join(" ")}
      className="sm:min-h-29.5 sm:grid-cols-[auto_1fr_auto]"
    >
      <div className={cn(showNets && "sm:row-span-2")}>
        <Node
          icon={router ? RouterIcon : MonitorSmartphoneIcon}
          name={name.trim() || "This peer"}
          address={peer?.address}
        />
      </div>
      {showNets && (
        <>
          <div className={lane}>
            <Arrow branch dashed={!lines.length}>
              <span className={cn(lines.length > 0 && "text-foreground")}>
                {lines.length ? "tunnel → VPS" : "nothing uses the tunnel"}
              </span>
            </Arrow>
          </div>
          <Destination icon={NetworkIcon} name={nets}>
            {lines.length
              ? lines.map((l) => (
                  <span key={l.note}>
                    <span className="font-mono">{shorten(l.list)}</span>
                    {l.note && (
                      <span className={cn(l.dead && "text-warning-text")}>
                        {l.list.length > 1 ? " · " : " "}
                        {l.note}
                      </span>
                    )}
                  </span>
                ))
              : "none yet"}
          </Destination>
        </>
      )}
      <div className={lane}>
        <Arrow branch dashed={internet === "own"}>
          <span className={cn(internet === "blocked" ? "text-warning-text" : internet !== "own" && "text-foreground")}>
            {way}
          </span>
        </Arrow>
      </div>
      <Destination
        icon={internet === "blocked" ? ShieldXIcon : GlobeIcon}
        tile={internet === "blocked" ? "text-warning-text" : undefined}
        name="Internet"
      >
        {internet === "own" ? "and everything else" : internet === "blocked" ? "not reachable" : null}
      </Destination>
    </Diagram>
  )
}

/** Where a lane ends, with room for a list of networks beside the icon. */
function Destination({
  icon,
  tile,
  name,
  children,
}: {
  icon: LucideIcon
  tile?: string
  name: string
  children: React.ReactNode
}) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 pl-8 sm:w-64 sm:pl-0">
      <Tile icon={icon} className={tile} />
      <span className="grid min-w-0">
        <span className="text-xs font-medium">{name}</span>
        {children && <span className="grid text-[11px] leading-4 wrap-anywhere text-muted-foreground">{children}</span>}
      </span>
    </div>
  )
}
