import * as React from "react"
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  MonitorIcon,
  MonitorSmartphoneIcon,
  RouterIcon,
  ShieldXIcon,
  type LucideIcon,
} from "lucide-react"

import type { AppState, Peer } from "@/lib/api"
import { lanClosed, visitorFor } from "@/lib/peer-traffic"
import { cn } from "@/lib/utils"

// A small picture for the peer form: what a choice does to the traffic, with the real names and
// addresses. It runs left to right, and top to bottom on a phone.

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
        {address && <span className="font-mono text-xs wrap-anywhere text-muted-foreground">{address}</span>}
      </span>
    </div>
  )
}

/** An arrow with its label above the line. */
function Arrow({ children, back }: { children: React.ReactNode; back?: boolean }) {
  const Down = back ? ArrowUpIcon : ArrowDownIcon
  return (
    <div className="flex min-w-0 items-center gap-2 sm:flex-col sm:gap-1">
      <Down className="size-3.5 shrink-0 text-muted-foreground sm:hidden" />
      <span className="max-w-full min-w-0 text-xs text-balance text-muted-foreground sm:text-center">{children}</span>
      <span className="hidden w-full items-center text-muted-foreground sm:flex">
        {back && <ArrowLeftIcon className="-mr-1 size-3.5 shrink-0" />}
        <span className="flex-1 border-t border-current" />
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
      <p className="text-sm">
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
