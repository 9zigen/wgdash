import {
  ArrowLeftRightIcon,
  Building2Icon,
  GlobeIcon,
  MonitorSmartphoneIcon,
  NetworkIcon,
  RouterIcon,
  ServerIcon,
  type LucideIcon,
} from "lucide-react"

import type { Peer } from "@/lib/api"
import type { PeerTemplate } from "@/lib/templates"
import { cn } from "@/lib/utils"

// Where a peer's traffic goes, in three stops. Decoration for sighted people: the text beside it says
// the same.

function Stop({ icon: Icon, label, className }: { icon: LucideIcon; label?: string; className?: string }) {
  return (
    <span className="grid justify-items-center gap-1 text-xs text-muted-foreground">
      <span className={cn("flex size-9 items-center justify-center rounded-lg bg-raised text-foreground", className)}>
        <Icon className="size-4.5" />
      </span>
      {label}
    </span>
  )
}

function Wire({ both }: { both?: boolean }) {
  const line = "h-0 flex-1 border-t-[1.5px] border-foreground/60"
  return (
    // on the middle of the tiles, not of tile and label
    <span className="flex h-9 min-w-4 flex-1 items-center gap-1 px-1.5">
      <span className={line} />
      {both && (
        <>
          <ArrowLeftRightIcon className="size-4 shrink-0" />
          <span className={line} />
        </>
      )}
    </span>
  )
}

/** What a role does in a network. */
export function RolePicture({
  role,
  sites,
  internet,
  reachable,
  open,
}: {
  role: PeerTemplate
  /** How many sites a new one would join. */
  sites: number
  /** Whether it gets the VPS's internet there. */
  internet: boolean
  /** Whether the internet can reach it, on the VPS's address. */
  reachable: boolean
  open?: boolean
}) {
  const networks = { icon: NetworkIcon, label: "your networks" }
  const world = internet ? { icon: GlobeIcon, label: "internet" } : networks
  const end = {
    device: world,
    home: world,
    site: { icon: Building2Icon, label: sites === 1 ? "1 site" : sites ? `${sites} sites` : "other sites" },
    server: networks,
    custom: undefined,
  }[role.id]
  if (!end) return null
  return (
    <span aria-hidden className="flex w-full max-w-80 items-start">
      <Stop
        icon={role.icon}
        className={cn(
          "transition-colors group-hover:bg-primary group-hover:text-primary-foreground",
          open && "bg-primary text-primary-foreground",
        )}
      />
      <Wire />
      <Stop icon={ServerIcon} label="VPS" />
      <Wire both={reachable} />
      <Stop icon={end.icon} label={end.label} />
    </span>
  )
}

const WIDTH = 72
const WIRE = `M2 16H${WIDTH - 2}`

/** The way from a peer to the VPS: waiting, or working. `first` plays the moment it starts to work. */
export function LinkPicture({ peer, up, first }: { peer: Peer; up: boolean; first: boolean }) {
  const Icon = peer.routed_subnets.length || peer.public_ipv4 ? RouterIcon : MonitorSmartphoneIcon
  const tile = cn(
    "relative flex size-8 shrink-0 items-center justify-center rounded-lg bg-raised transition-colors duration-500",
    up && "text-success-text",
  )
  return (
    <span aria-hidden className="flex shrink-0 items-center">
      <span className={tile}>
        <Icon className="size-4" />
      </span>
      <span className="relative h-8" style={{ width: WIDTH }}>
        <svg className="absolute inset-0 size-full fill-none">
          <path
            d={WIRE}
            strokeWidth={1.5}
            strokeDasharray={up ? undefined : "4 4"}
            className={cn(up ? "stroke-success-text" : "stroke-foreground/60 motion-safe:animate-waiting")}
          />
          {first && up && (
            <path
              d={WIRE}
              pathLength={1}
              strokeDasharray="1 1"
              strokeWidth={3}
              className="animate-travel-line stroke-success"
            />
          )}
        </svg>
        {first && up && (
          <span
            className="absolute top-0 left-0 size-3 animate-deliver rounded-full bg-success"
            style={{ offsetPath: `path("${WIRE}")` }}
          />
        )}
      </span>
      <span className={tile}>
        <ServerIcon className="size-4" />
        {first && up && <span className="absolute inset-0 animate-arrive rounded-lg ring-2 ring-success" />}
      </span>
    </span>
  )
}
