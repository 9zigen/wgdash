import type { AppState, Network, Peer } from "@/lib/api"
import { listText } from "@/lib/format"
import { isInside, overlap } from "@/lib/prefix"

export type Links = Pick<AppState, "links" | "one_way">

/** Whether peers in network a may open connections to peers in network b. */
export const allows = (l: Links, a: string, b: string) =>
  l.links.some((x) => x.includes(a) && x.includes(b)) || l.one_way.some(([from, to]) => from === a && to === b)

/** Opens or closes the way from a to b. The way back and all other links stay as they are. */
export function setWay(l: Links, a: string, b: string, open: boolean): Links {
  const back = allows(l, b, a)
  const other = (x: [string, string]) => !(x.includes(a) && x.includes(b))
  const links = l.links.filter(other)
  const one_way = l.one_way.filter(other)
  if (open && back) links.push([a, b])
  else if (open) one_way.push([a, b])
  else if (back) one_way.push([b, a])
  return { links, one_way }
}

type Net = Pick<Network, "id" | "name">

/** How two networks stand to each other, in words. */
export function describeLink(l: Links, a: Net, b: Net): { title: string; description: string } {
  const there = allows(l, a.id, b.id)
  const back = allows(l, b.id, a.id)
  if (there && back)
    return {
      title: `${a.name} and ${b.name} linked both ways`,
      description: "Peers in each network can connect to the other one.",
    }
  if (!there && !back)
    return { title: `${a.name} and ${b.name} unlinked`, description: "Neither can open connections to the other." }
  const [from, to] = there ? [a, b] : [b, a]
  return {
    title: `${from.name} can connect to ${to.name}`,
    description: `Peers in ${to.name} can reply, but not connect back.`,
  }
}

type Device = Pick<Peer, "name" | "network_id" | "enabled" | "effective_routing" | "routed_subnets" | "site_nat">

/** Two networks, whichever comes first. */
export const pairKey = (a: string, b: string) => [a, b].sort().join("|")

/** Whether the config of this device names the other networks, so that it needs a new one for a new link. */
export const learnsRoutes = (p: Pick<Device, "effective_routing" | "routed_subnets" | "site_nat">) =>
  // a gateway that masquerades lists the networks it translates in its config, even in full tunnel
  p.effective_routing === "split" || (p.effective_routing === "full" && p.site_nat && p.routed_subnets.length > 0)

/**
 * What is left to do on devices that don't know the way to a new network yet. A message that goes
 * away by itself keeps the list short; one that stays names every device.
 */
function reimportHint(peers: Device[], network: string, everyName = false): string {
  const shortList = (of: Device[]) => {
    const names = of.map((p) => p.name)
    return names.length > 3 && !everyName ? [...names.slice(0, 2), `${names.length - 2} more`] : names
  }
  const split = shortList(peers.filter(learnsRoutes))
  const custom = shortList(peers.filter((p) => p.effective_routing === "custom"))
  const hints = []
  if (split.length) hints.push(`Re-import the config on ${listText(split)}.`)
  if (custom.length) hints.push(`Add ${network} to the custom routes of ${listText(custom)}.`)
  return hints.join(" ")
}

/** The devices that need a new config, or a longer list of their own, before a new link works for them. */
export const lateFor = <P extends Device>(peers: P[], a: string, b: string) =>
  peers.filter(
    (p) => p.enabled && [a, b].includes(p.network_id) && (learnsRoutes(p) || p.effective_routing === "custom"),
  )

/** What is left to do when networks a and b were just linked. */
export function newRoutesHint(peers: Device[], a: string, b: string, everyName = false): string {
  return reimportHint(
    peers.filter((p) => p.enabled && [a, b].includes(p.network_id)),
    "the other network",
    everyName,
  )
}

/** What is left to do on the other devices when a peer in this network gets these LANs behind it. */
export function newLanHint(
  state: Links & {
    networks: Pick<Network, "id" | "isolate">[]
    peers: (Device & Pick<Peer, "id" | "client_allowed_ips">)[]
  },
  networkId: string,
  selfId: string | undefined,
  lans: string[],
): string {
  if (!lans.length) return ""
  const isolated = state.networks.find((n) => n.id === networkId)?.isolate
  const others = state.peers.filter((p) => {
    if (!p.enabled || p.id === selfId) return false
    // a custom list may have it already
    if (p.effective_routing === "custom" && lans.every((lan) => isInside(lan, p.client_allowed_ips))) return false
    return p.network_id === networkId
      ? !isolated
      : allows(state, p.network_id, networkId) || allows(state, networkId, p.network_id)
  })
  return reimportHint(others, lans.length > 1 ? "these networks" : lans[0])
}

/** Who has these addresses already. Two LANs can't use the same ones: the VPS has one route for each. */
export function takenBy(
  state: {
    networks: Pick<Network, "name" | "cidr" | "cidr6">[]
    peers: Pick<Peer, "id" | "name" | "routed_subnets" | "public_prefixes">[]
  },
  lan: string,
  selfId?: string,
): string | undefined {
  const uses = (nets: string[]) => nets.some((net) => net && overlap(lan, net))
  return (
    state.networks.find((n) => uses([n.cidr, n.cidr6]))?.name ??
    state.peers.find((p) => p.id !== selfId && uses([...p.routed_subnets, ...p.public_prefixes]))?.name
  )
}
