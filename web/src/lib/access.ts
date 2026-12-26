import type { AppState, Network, Peer } from "@/lib/api"
import { allows, learnsRoutes, type Links, pairKey } from "@/lib/links"
import { isInside } from "@/lib/prefix"

// Which peer can open connections to which, and why not. The server works this out as well (mayOpen
// and Reaches in internal/render/render.go) and has the last word; this explains it, and tells what
// a change to the network links would do.

type State = Pick<AppState, "networks" | "peers">

/** How two peers get on, seen from the first one. */
export type Way = "both" | "forth" | "back" | "none"

export const wayOf = (forth: boolean, back: boolean): Way =>
  forth ? (back ? "both" : "forth") : back ? "back" : "none"

const networkOf = (state: State, p: Peer) => state.networks.find((n) => n.id === p.network_id)

/** Whether the firewall lets a start a connection to b. */
const mayOpen = (state: State, links: Links, a: Peer, b: Peer) =>
  a.network_id === b.network_id ? !networkOf(state, a)?.isolate : allows(links, a.network_id, b.network_id)

/** Whether a sends to b, and takes what comes from it. Only a list made by hand can leave it out. */
const lists = (a: Peer, b: Peer) => a.effective_routing !== "custom" || isInside(b.address, a.client_allowed_ips)

/** Whether a could start a connection to b with these links between the networks. */
export const reachesWith = (state: State, links: Links, a: Peer, b: Peer) =>
  a.id !== b.id && a.enabled && b.enabled && mayOpen(state, links, a, b) && lists(a, b) && lists(b, a)

export type Fix =
  /** Let one network connect to another. */
  | { kind: "link"; from: Network; to: Network }
  /** The peer's own list has to change. */
  | { kind: "peer"; peer: Peer }
  /** The network isolates its peers. */
  | { kind: "isolate"; network: Network }

export interface Reason {
  way: Way
  /** How far a connection from the first peer gets: it never leaves, stops at the VPS, or is dropped on arrival. */
  stop?: "start" | "vps" | "end"
  /** Peers that need their new config before the connection works. */
  late: Peer[]
  text: string
  fixes: Fix[]
}

/**
 * Why the first peer can or can't connect to the second, and what would change that. The new links
 * are those whose devices may still have the old config, as pairKey writes them.
 */
export function reason(state: State & Links, a: Peer, b: Peer, newLinks: string[] = []): Reason {
  const way = wayOf(a.reaches.includes(b.id), b.reaches.includes(a.id))
  if (way === "both" || way === "forth") {
    const late = newLinks.includes(pairKey(a.network_id, b.network_id)) ? [a, b].filter(learnsRoutes) : []
    const text = [
      way === "both"
        ? `${a.name} and ${b.name} can connect to each other.`
        : `${a.name} can connect to ${b.name}, which can only reply.`,
      late.length === 1 && `${late[0].name} needs its new config first.`,
      late.length === 2 && "Both need their new config first.",
    ]
    return { way, late, text: text.filter(Boolean).join(" "), fixes: [] }
  }

  const from = networkOf(state, a)
  const to = networkOf(state, b)
  const because: string[] = []
  const fixes: Fix[] = []
  let stop: Reason["stop"]
  if (from && to && !mayOpen(state, state, a, b)) {
    stop = "vps"
    if (from.id === to.id) {
      because.push(`${from.name} isolates its peers.`)
      fixes.push({ kind: "isolate", network: from })
    } else {
      because.push(`No link from ${from.name} to ${to.name}.`)
      fixes.push({ kind: "link", from, to })
    }
  }
  for (const [p, other] of [
    [a, b],
    [b, a],
  ]) {
    if (lists(p, other)) continue
    because.push(`AllowedIPs of ${p.name} leave out ${other.name}.`)
    fixes.push({ kind: "peer", peer: p })
  }
  if (!lists(a, b)) stop = "start"
  else stop ??= "end"
  return {
    way,
    stop,
    late: [],
    text: [
      way === "back" ? `${a.name} can only reply to ${b.name}.` : `${a.name} and ${b.name} can't reach each other.`,
      ...because,
      fixes.length > 1 && `Needs ${fixes.length === 2 ? "both" : "all"} changes.`,
    ]
      .filter(Boolean)
      .join(" "),
    fixes,
  }
}

/** The connections that would start or stop working with other links, as "from>to" peer ids. */
export function changes(state: State & Links, next: Links): { gained: Set<string>; lost: Set<string> } {
  const gained = new Set<string>()
  const lost = new Set<string>()
  for (const a of state.peers)
    for (const b of state.peers) {
      const now = reachesWith(state, state, a, b)
      if (now === reachesWith(state, next, a, b)) continue
      ;(now ? lost : gained).add(`${a.id}>${b.id}`)
    }
  return { gained, lost }
}

/** The same in a sentence: who could then connect to whom, or who can, once it is done. */
export function describeChanges(state: State, { gained, lost }: ReturnType<typeof changes>, done = false): string {
  const all = gained.size ? gained : lost
  if (!all.size) return "No peer would notice, as nobody is there yet or their own AllowedIPs leave each other out."
  const names = (side: 0 | 1) => {
    const ids = [...new Set([...all].map((k) => k.split(">")[side]))]
    const list = ids.map((id) => state.peers.find((p) => p.id === id)?.name ?? id)
    if (list.length === 1) return list[0]
    return list.length > 3
      ? `${list.slice(0, 2).join(", ")} and ${list.length - 2} more`
      : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`
  }
  const [then, noLonger] = done ? ["can now", "can no longer"] : ["could then", "could no longer"]
  return `${names(0)} ${gained.size ? then : noLonger} connect to ${names(1)}.`
}
