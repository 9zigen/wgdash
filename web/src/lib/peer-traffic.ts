import type { AppState, Peer, Routing } from "@/lib/api"
import { allows } from "@/lib/links"
import { inside, isInside, isPrefix, isPrivate, parse } from "@/lib/prefix"

// What a peer's settings do to its traffic. The peer form draws and explains this before anything
// is saved, so it has to follow the server's rules: see SplitAllowedIPs, Internet and mayOpen in
// internal/render/render.go.

type State = Pick<AppState, "networks" | "peers" | "links" | "one_way">

/** The peers that may open connections to the LAN behind a peer. */
function visitors(state: State, networkId: string, selfId?: string): Peer[] {
  const isolated = state.networks.find((n) => n.id === networkId)?.isolate
  return state.peers.filter(
    (p) =>
      p.enabled && p.id !== selfId && (p.network_id === networkId ? !isolated : allows(state, p.network_id, networkId)),
  )
}

/**
 * Someone to show visiting the LAN. A plain device makes a clearer example than another router.
 * With a custom list, the gateway only takes traffic from the networks on it: `accepts`.
 */
export function visitorFor(
  state: State,
  networkId: string,
  selfId?: string,
  accepts?: string[],
): { peer: Peer; accepted: boolean } | undefined {
  const all = visitors(state, networkId, selfId)
  const accepted = all.filter((p) => !accepts || isInside(p.address, accepts))
  const from = accepted.length ? accepted : all
  const peer = from.find((p) => !p.routed_subnets.length) ?? from[0]
  return peer && { peer, accepted: accepted.length > 0 }
}

/** Whether the firewall shuts everyone out: the network isolates its peers and no other may connect. */
export function lanClosed(state: State, networkId: string): boolean {
  const net = state.networks.find((n) => n.id === networkId)
  return !!net?.isolate && !state.networks.some((n) => n.id !== networkId && allows(state, n.id, networkId))
}

/** What the tunnel carries, by what the peer can do there. */
export interface Routes {
  open: string[]
  /** Linked one way: peers there can connect to this one, which can only reply. */
  replies: string[]
  /** Its own network, when that isolates its peers: only the VPS answers. */
  isolated: string[]
  /** Typed by hand, and in a network that is not linked to this one. */
  unlinked: string[]
  /** Typed by hand, and private, but no other peer has it. */
  unknown: string[]
  /** Typed by hand, and on the internet, where the VPS does not let this peer out. */
  blocked: string[]
}

const noRoutes = (): Routes => ({ open: [], replies: [], isolated: [], unlinked: [], unknown: [], blocked: [] })

/** The networks the VPS knows, sorted by how this peer gets on with them. */
function knownRoutes(state: State, networkId: string, selfId?: string): Routes {
  const routes = noRoutes()
  // its own network first
  for (const n of [...state.networks].sort((a, b) => +(b.id === networkId) - +(a.id === networkId))) {
    const own = n.id === networkId
    const kind =
      own && n.isolate
        ? "isolated"
        : own || allows(state, networkId, n.id)
          ? "open"
          : allows(state, n.id, networkId)
            ? "replies"
            : "unlinked"
    routes[kind].push(...[n.cidr, n.cidr6].filter(Boolean))
    for (const p of state.peers) {
      if (!p.enabled || p.network_id !== n.id || p.id === selfId) continue
      routes[kind].push(...p.routed_subnets)
      // without a link, a public prefix is judged like any other internet address
      if (kind !== "unlinked") routes[kind].push(...p.public_prefixes)
    }
  }
  return routes
}

/** What split tunnel sends to the VPS: the peer's own network, the linked ones and what is behind them. */
export function splitRoutes(state: State, networkId: string, selfId?: string): Routes {
  const known = knownRoutes(state, networkId, selfId)
  // the server leaves out the LANs behind isolated neighbours
  const lans = state.peers.filter((p) => p.network_id === networkId && p.id !== selfId).flatMap((p) => p.routed_subnets)
  return { ...known, isolated: known.isolated.filter((r) => !lans.includes(r)), unlinked: [] }
}

/** What becomes of traffic to a network typed into AllowedIPs. */
function judge(typed: string, known: Routes, internetAllowed: boolean, exit: boolean): keyof Routes {
  const net = parse(typed)!
  const kinds = Object.keys(known) as (keyof Routes)[]
  // the closest network around it decides
  const around = kinds
    .flatMap((kind) => known[kind].map((r) => ({ kind, at: parse(r) })))
    .filter((k) => k.at && inside(net, k.at))
    .sort((a, b) => b.at!.bits - a.at!.bits)[0]
  if (around) return around.kind
  if (!isPrivate(net)) return internetAllowed ? "open" : "blocked"
  // a wider range is as good as the best network in it
  const within = kinds.find((kind) => known[kind].some((r) => inside(parse(r)!, net)))
  // an exit peer gets everything else, and may know the way
  return within ?? (exit && internetAllowed ? "open" : "unknown")
}

/** Where the internet traffic goes: "v6" sends only IPv6 into the tunnel, "blocked" nothing gets out. */
export type InternetWay = "own" | "vpn" | "v6" | "blocked"

export interface Traffic {
  routes: Routes
  internet: InternetWay
}

const covers = (routes: string[], all: string, halves: string[]) =>
  routes.includes(all) || halves.every((h) => routes.includes(h))
const defaults = ["0.0.0.0/0", "0.0.0.0/1", "128.0.0.0/1", "::/0", "::/1", "8000::/1"]

/** What goes into the tunnel for these settings. `extra` is the AllowedIPs field; invalid entries are skipped. */
export function traffic(
  state: State,
  networkId: string,
  selfId: string | undefined,
  routing: Routing,
  extra: string[],
  /** Whether the VPS has a way out to the internet for this peer. */
  internetAllowed: boolean,
): Traffic {
  const typed = routing === "full" ? [] : extra.filter(isPrefix)
  const v4 = routing === "full" || covers(typed, "0.0.0.0/0", ["0.0.0.0/1", "128.0.0.0/1"])
  const v6 = routing === "full" || covers(typed, "::/0", ["::/1", "8000::/1"])
  // the default routes are the internet lane; half of one is a network like any other
  const nets = typed.filter((r) => !defaults.includes(r) || !(r.includes(":") ? v6 : v4))
  const known = knownRoutes(state, networkId, selfId)
  const exit = state.networks.find((n) => n.id === networkId)?.egress === "peer"
  const routes = routing === "custom" ? noRoutes() : splitRoutes(state, networkId, selfId)
  const listed = Object.values(routes).flat()
  for (const net of nets)
    // no need to repeat what is on the list already
    if (!listed.some((r: string) => inside(parse(net)!, parse(r)!)))
      routes[judge(net, known, internetAllowed, exit)].push(net)
  return { routes, internet: !v4 && !v6 ? "own" : !internetAllowed ? "blocked" : v4 ? "vpn" : "v6" }
}
