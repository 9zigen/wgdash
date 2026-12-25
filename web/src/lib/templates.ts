import {
  Building2Icon,
  HouseIcon,
  NetworkIcon,
  ServerIcon,
  ShieldOffIcon,
  SlidersHorizontalIcon,
  SmartphoneIcon,
  type LucideIcon,
} from "lucide-react"

import type { AppState, Egress, Network, Routing } from "@/lib/api"

export type PeerTemplateId = "device" | "home" | "site" | "server" | "custom"

export interface PeerTemplate {
  id: PeerTemplateId
  icon: LucideIcon
  title: string
  description: string
  /** egress the network should have for this role (used to pick a default network) */
  prefers?: Egress
  values: Partial<{
    routing: Routing
    no_internet: boolean
    site_nat: boolean
    public_ipv4: string
    keepalive: number
  }>
}

export const PEER_TEMPLATES: PeerTemplate[] = [
  {
    id: "device",
    icon: SmartphoneIcon,
    title: "Device",
    description: "Phone or laptop. All its traffic goes through the VPS.",
    prefers: "nat",
    values: { routing: "full", no_internet: false },
  },
  {
    id: "home",
    icon: HouseIcon,
    title: "Home router · static IP",
    description:
      "Takes over the VPS public IPv4 (every port) and a routed public IPv6 prefix. Fully transparent, no NAT for IPv6.",
    prefers: "nat",
    values: { routing: "full", no_internet: false, public_ipv4: "auto", site_nat: false, keepalive: 25 },
  },
  {
    id: "site",
    icon: Building2Icon,
    title: "Site · LAN bridge",
    description: "Joins a LAN to the other sites. No internet through the VPN.",
    prefers: "none",
    values: { routing: "split", no_internet: true, site_nat: true, keepalive: 25 },
  },
  {
    id: "server",
    icon: ServerIcon,
    title: "Server / IoT",
    description: "Reaches the private networks only. No internet through the VPN.",
    values: { routing: "split", no_internet: true },
  },
  {
    id: "custom",
    icon: SlidersHorizontalIcon,
    title: "Custom",
    description: "Start from defaults and configure everything yourself.",
    values: {},
  },
]

export function defaultNetworkFor(state: AppState, t: PeerTemplate | undefined, fallback?: string): string {
  if (fallback && state.networks.some((n) => n.id === fallback)) return fallback
  const preferred = state.networks.filter((n) => n.egress === t?.prefers)
  // sites want to reach each other, which a network that isolates its peers does not allow
  const site =
    t?.id === "site" ? (preferred.find((n) => !n.isolate) ?? state.networks.find((n) => !n.isolate)) : undefined
  return (site ?? preferred[0] ?? state.networks.find((n) => n.egress === "nat") ?? state.networks[0])?.id ?? ""
}

export type NetworkTemplateId = "access" | "bridge" | "custom"

export const NETWORK_TEMPLATES: {
  id: NetworkTemplateId
  icon: LucideIcon
  title: string
  description: string
  values: Partial<Pick<Network, "name" | "egress" | "isolate">>
}[] = [
  {
    id: "access",
    icon: NetworkIcon,
    title: "Remote access",
    description: "Devices and home routers. Internet through the VPS; public IP passthrough available.",
    values: { name: "remote", egress: "nat" },
  },
  {
    id: "bridge",
    icon: ShieldOffIcon,
    title: "Private LAN bridge",
    description: "Site-to-site between two or more LANs. No internet access at all.",
    values: { name: "bridge", egress: "none" },
  },
  {
    id: "custom",
    icon: SlidersHorizontalIcon,
    title: "Custom",
    description: "Choose egress, isolation and subnets yourself.",
    values: {},
  },
]

/** Parse a CIDR for display grouping. */
export const isV6 = (cidr: string) => cidr.includes(":")
