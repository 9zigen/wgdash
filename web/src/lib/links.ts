import type { AppState, Network, Peer } from "@/lib/api"
import { listText } from "@/lib/format"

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

/** What is left to do on the devices when a and b were just linked: some don't know the way yet. */
export function newRoutesHint(
  peers: Pick<Peer, "name" | "network_id" | "enabled" | "effective_routing" | "routed_subnets" | "site_nat">[],
  a: string,
  b: string,
): string {
  const linked = peers.filter((p) => p.enabled && [a, b].includes(p.network_id))
  const shortList = (of: typeof peers) => {
    const names = of.map((p) => p.name)
    return names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names
  }
  // a gateway that masquerades lists the networks it translates in its config, even in full tunnel
  const gateway = (p: (typeof peers)[number]) => p.site_nat && p.routed_subnets.length > 0
  const split = shortList(
    linked.filter((p) => p.effective_routing === "split" || (p.effective_routing === "full" && gateway(p))),
  )
  const custom = shortList(linked.filter((p) => p.effective_routing === "custom"))
  const hints = []
  if (split.length) hints.push(`Re-import the config on ${listText(split)}.`)
  if (custom.length) hints.push(`Add the other network to the custom routes of ${listText(custom)}.`)
  return hints.join(" ")
}
