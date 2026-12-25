import * as React from "react"
import { GlobeIcon, HouseIcon, RouteIcon, WifiIcon, WifiOffIcon, CircleSlashIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { AppState, Peer } from "@/lib/api"
import { cn } from "@/lib/utils"

const routingLabel = { full: "full tunnel", split: "split tunnel", custom: "custom" } as const

const LAN_SHOWN = 2

/**
 * The LAN subnets behind a peer. A site can route many; the first two show, and a small button
 * lists the rest in place (and folds them again), so one long list never spills over the
 * neighbouring column.
 */
function LanBadge({ subnets, nat }: { subnets: string[]; nat: boolean }) {
  const [all, setAll] = React.useState(false)
  const hidden = subnets.length - LAN_SHOWN
  const shown = all || hidden <= 0 ? subnets : subnets.slice(0, LAN_SHOWN)
  return (
    <span className="flex max-w-full min-w-0 flex-wrap items-center gap-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="outline" className={cn("max-w-full shrink font-mono", all && "h-auto whitespace-normal")}>
            <HouseIcon /> <span className={cn("min-w-0", !all && "truncate")}>{shown.join(", ")}</span>
            <span className="shrink-0 font-sans text-muted-foreground">· {nat ? "NAT" : "routed"}</span>
          </Badge>
        </TooltipTrigger>
        <TooltipContent>LAN behind this peer</TooltipContent>
      </Tooltip>
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setAll((a) => !a)}
          aria-expanded={all}
          aria-label={all ? "Show fewer subnets" : `Show all ${subnets.length} subnets`}
          className="relative h-5 cursor-pointer rounded-md bg-chip px-1.5 text-xs leading-5 font-medium text-muted-foreground transition-colors outline-none after:absolute after:-inset-x-1 after:-inset-y-2.5 after:content-[''] hover:bg-chip-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {all ? "less" : `+${hidden}`}
        </button>
      )}
    </span>
  )
}

export function RoutingBadges({ peer: p }: { peer: Peer }) {
  return (
    <div className="flex flex-wrap gap-1">
      {p.is_exit ? (
        <Badge variant="secondary">
          <RouteIcon /> exit node
        </Badge>
      ) : (
        <Badge variant="secondary">{routingLabel[p.effective_routing]}</Badge>
      )}
      {p.no_internet && (
        <Badge variant="outline" className="text-muted-foreground">
          <WifiOffIcon /> no internet
        </Badge>
      )}
      {p.public_ipv4_resolved && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="public" className="font-mono">
              <GlobeIcon /> {p.public_ipv4_resolved}
            </Badge>
          </TooltipTrigger>
          <TooltipContent>VPS public IPv4 forwarded 1:1 to this peer</TooltipContent>
        </Tooltip>
      )}
      {p.public_ipv4 && !p.public_ipv4_resolved && (
        <Badge variant="destructive">
          <GlobeIcon /> no WAN IPv4
        </Badge>
      )}
      {p.public_prefixes.map((pp) => (
        <Tooltip key={pp}>
          <TooltipTrigger asChild>
            <Badge variant="public" className="font-mono">
              <GlobeIcon /> {pp}
            </Badge>
          </TooltipTrigger>
          <TooltipContent>Public prefix routed to this peer – no NAT</TooltipContent>
        </Tooltip>
      ))}
      {p.routed_subnets.length > 0 && <LanBadge subnets={p.routed_subnets} nat={p.site_nat} />}
    </div>
  )
}

export function InternetBadge({ peer: p, state }: { peer: Peer; state: AppState }) {
  switch (p.internet) {
    case "vps":
      return (
        <Badge variant="secondary">
          <GlobeIcon /> via VPS
        </Badge>
      )
    case "exit": {
      const n = state.networks.find((x) => x.id === p.network_id)
      const ex = state.peers.find((x) => x.id === n?.exit_peer_id)
      return (
        <Badge variant="secondary">
          <RouteIcon /> via {ex?.name ?? "exit"}
        </Badge>
      )
    }
    case "exit-node":
      return (
        <Badge variant="secondary">
          <RouteIcon /> exit node
        </Badge>
      )
    case "blocked":
      return (
        <Badge variant="outline" className="text-muted-foreground">
          <CircleSlashIcon /> blocked
        </Badge>
      )
    default:
      // the same for the device either way; whether it could use the VPN's is a detail
      return (
        <Badge
          variant="outline"
          title={
            p.no_internet
              ? "Uses its own internet connection. The VPN's is switched off for it."
              : "Uses its own internet connection, not the VPN's."
          }
        >
          <WifiIcon /> own
        </Badge>
      )
  }
}
