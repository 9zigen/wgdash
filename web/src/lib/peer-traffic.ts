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
  /** Typed by hand, and IPv6, which this peer has no address for. */
  no6: string[]
  /** Behind a peer that lists its networks by hand and left this one out: it drops what comes from here. */
  refused: string[]
}

const noRoutes = (): Routes => ({
  open: [],
  replies: [],
  isolated: [],
  unlinked: [],
  unknown: [],
  blocked: [],
  no6: [],
  refused: [],
})

/** What a peer in one network can do in another, or in its own. */
const relation = (state: State, networkId: string, n: State["networks"][number]) =>
  n.id === networkId && n.isolate
    ? "isolated"
    : n.id === networkId || allows(state, networkId, n.id)
      ? "open"
      : allows(state, n.id, networkId)
        ? "replies"
        : "unlinked"

/** Where the peer sends from. New, or on its way to another network, it has no address there yet. */
interface Source {
  address?: string
  address6?: string
  /** The LANs behind it. */
  behind: string[]
  /** Its public prefixes. */
  prefixes?: string[]
}

const isV6 = (net: string) => net.includes(":")

/** Whether the peer has an IPv6 address to send from. */
const speaks6 = (state: State, networkId: string, me: Source) =>
  !!state.networks.find((n) => n.id === networkId)?.cidr6 || [...me.behind, ...(me.prefixes ?? [])].some(isV6)

/** The same for the internet. An exit peer only takes the network's own addresses and public prefixes. */
const speaks6Outside = (state: State, networkId: string, me: Source) => {
  const home = state.networks.find((n) => n.id === networkId)
  return home?.egress === "peer" ? !!home.cidr6 || !!me.prefixes?.some(isV6) : speaks6(state, networkId, me)
}

/** Whether WireGuard on the other side drops what comes from here, because its AllowedIPs don't list it. */
function refuses(peer: Peer, state: State, networkId: string, me: Source, v6: boolean): boolean {
  if (peer.effective_routing !== "custom") return false
  const home = state.networks.find((n) => n.id === networkId)
  const source = v6
    ? me.address6 || home?.cidr6 || [...(me.prefixes ?? []), ...me.behind].find(isV6)
    : isPrefix(me.address ?? "")
      ? me.address
      : home?.cidr
  return !!source && !isInside(source, peer.client_allowed_ips)
}

/** The networks the VPS knows, sorted by how this peer gets on with them. */
function knownRoutes(state: State, networkId: string, selfId?: string): Routes {
  const routes = noRoutes()
  // its own network first
  for (const n of [...state.networks].sort((a, b) => +(b.id === networkId) - +(a.id === networkId))) {
    const kind = relation(state, networkId, n)
    routes[kind].push(...[n.cidr, n.cidr6].filter(Boolean))
    for (const p of state.peers) {
      if (!p.enabled || p.network_id !== n.id || p.id === selfId) continue
      routes[kind].push(...p.routed_subnets)
      // isolation leaves these alone: they are open to the internet as well
      routes[kind === "isolated" ? "open" : kind].push(...p.public_prefixes)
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
  // an exit peer gets everything else, and may know the way
  return exit && internetAllowed ? "open" : "unknown"
}

/**
 * Where the internet traffic goes. "blocked": into the tunnel, and no further. "v6" and "v6blocked": the
 * same for IPv6 only, while IPv4 stays on the device's own connection.
 */
export type InternetWay = "own" | "vpn" | "v6" | "blocked" | "v6blocked"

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
  me: Source = { behind: [] },
): Traffic {
  const typed = routing === "full" ? [] : extra.filter(isPrefix)
  const v4 = routing === "full" || covers(typed, "0.0.0.0/0", ["0.0.0.0/1", "128.0.0.0/1"])
  const v6 = routing === "full" || covers(typed, "::/0", ["::/1", "8000::/1"])
  // the default routes are the internet lane; half of one is a network like any other
  const nets = typed.filter((r) => !defaults.includes(r) || !(r.includes(":") ? v6 : v4))
  const six = speaks6(state, networkId, me)
  const known = knownRoutes(state, networkId, selfId)
  const exit = state.networks.find((n) => n.id === networkId)?.egress === "peer"
  const routes = routing === "custom" ? noRoutes() : splitRoutes(state, networkId, selfId)
  const kinds = Object.keys(routes) as (keyof Routes)[]
  const add = (kind: keyof Routes, net: string) => {
    // no need to repeat what is on the list already
    if (!kinds.some((k) => isInside(net, routes[k]))) routes[kind].push(net)
  }
  /** Lists the known networks inside a range one by one: it may be open to some and closed to others. */
  const unfold = (range: string, unlinked: boolean) => {
    const all = kinds.filter((k) => unlinked || k !== "unlinked")
    const found = all.flatMap((kind) => known[kind].filter((r) => isInside(r, [range])).map((r) => ({ kind, r })))
    found.forEach(({ kind, r }) => add(kind, r))
    return found.length > 0
  }
  for (const net of nets) {
    const n = parse(net)!
    if (n.v6 && !six) add("no6", net)
    else if (kinds.some((k) => isInside(net, known[k]))) add(judge(net, known, internetAllowed, exit), net)
    else if (!unfold(net, !defaults.includes(net)) || !isPrivate(n)) add(judge(net, known, internetAllowed, exit), net)
  }
  // a default route takes the private networks along
  if (routing === "custom" && v4) unfold("0.0.0.0/0", false)
  if (routing === "custom" && v6) unfold("::/0", false)
  if (!six) for (const kind of kinds) if (kind !== "no6") routes[kind] = routes[kind].filter((r) => !r.includes(":"))
  for (const p of state.peers) {
    if (!p.enabled || p.id === selfId) continue
    for (const lan of [...p.routed_subnets, ...p.public_prefixes]) {
      if (!refuses(p, state, networkId, me, lan.includes(":"))) continue
      for (const kind of ["open", "replies"] as const) {
        const theirs = routes[kind].filter((r) => isInside(r, [lan]))
        routes[kind] = routes[kind].filter((r) => !theirs.includes(r))
        routes.refused.push(...theirs)
      }
    }
  }
  const internet =
    !v4 && !v6
      ? "own"
      : v4
        ? internetAllowed
          ? "vpn"
          : "blocked"
        : internetAllowed && speaks6Outside(state, networkId, me)
          ? "v6"
          : "v6blocked"
  return { routes, internet }
}

/** The peer that traffic is followed from, with the settings in the form. */
export interface From extends Source {
  id?: string
  networkId: string
  /** The VPS's public IPv4, when it is forwarded to this peer. */
  publicIp?: string
  routing: Routing
  /** The AllowedIPs field. */
  extra: string[]
  /** Whether the VPS has a way out to the internet for it. */
  internetAllowed: boolean
}

/** Where traffic to one address ends up. */
export interface Trace {
  /**
   * What becomes of it: a kind of route at the VPS, "vps" for the VPS itself, "own" when it never
   * enters the tunnel, "self" and "behind" when it is on this side of it, or "mixed" for a range that
   * covers several networks.
   */
  way: keyof Routes | "vps" | "own" | "self" | "behind" | "mixed"
  /** For "own": what would become of it in the tunnel. */
  inside?: keyof Routes | "vps"
  internet: boolean
  network?: State["networks"][number]
  /** The peer that has the address, or the network it is in. */
  peer?: Peer
  /** Whether it is behind that peer, and not the peer itself. */
  behind?: boolean
  /** That peer lists its networks by hand and left this one out, so it drops what comes from here. */
  refused?: boolean
}

/** An address for what someone typed: the address itself, or the one of a peer or network with that name. */
export function lookUp(state: State, typed: string): string | undefined {
  // out of a browser's address bar or a log: https://10.0.5.20:8006/ or [fd08::2]:443
  const bare = typed.replace(/^[a-z]+:\/\/([^/]+).*$/i, "$1").replace(/^\[(.+)\](:\d+)?$|^([^:]+):\d+$/, "$1$3")
  if (isPrefix(bare)) return bare
  const same = (name: string) => [typed, bare].some((x) => name.toLowerCase() === x.toLowerCase())
  return state.peers.find((p) => same(p.name))?.address ?? state.networks.find((n) => same(n.name))?.cidr
}

/** Follows an address (or a network) through these settings. Undefined if it is neither. */
export function trace(state: State, me: From, to: string, vpsAddresses: string[] = []): Trace | undefined {
  const net = parse(to)
  // no device has these: "this network", multicast and reserved
  if (!net || isInside(to, ["0.0.0.0/8", "224.0.0.0/3", "ff00::/8", "::/128"])) return
  const within = (list: (string | undefined)[]) =>
    isInside(
      to,
      list.filter((x): x is string => !!x),
    )
  const others = state.peers.filter((p) => p.id !== me.id)
  const device = others.find((p) => within([p.address, p.address6]))
  // the closest network wins, as it does on the VPS
  const lan = others
    .flatMap((p) => [...p.routed_subnets, ...p.public_prefixes].map((net) => ({ p, net })))
    .filter((x) => within([x.net]))
    .sort((a, b) => parse(b.net)!.bits - parse(a.net)!.bits)[0]?.p
  // the VPS's own address, handed to a peer
  const forwarded = others.find((p) => p.enabled && within([p.public_ipv4_resolved]))
  const peer = device ?? lan ?? forwarded
  const found = {
    internet: !isPrivate(net),
    network:
      state.networks.find((n) => within([n.cidr, n.cidr6])) ?? state.networks.find((n) => n.id === peer?.network_id),
    peer,
    behind: !device && !!lan,
  }
  if (within([me.address, me.address6, me.publicIp, "127.0.0.0/8", "::1/128"])) return { ...found, way: "self" }
  if (within([...me.behind, ...(me.prefixes ?? [])])) return { ...found, way: "behind" }

  const known = knownRoutes(state, me.networkId, me.id)
  const parts = Object.values(known).flat() as string[]
  if (!within(parts) && parts.some((r) => isInside(r, [to]))) return { ...found, way: "mixed" }

  const home = state.networks.find((n) => n.id === me.networkId)
  const theirs = state.networks.find((n) => n.id === peer?.network_id)
  // what is not among the known routes goes by the peer's network: the VPS's address that is handed to
  // it, and whatever is behind a peer that is turned off
  const kind =
    peer && theirs && !device && (peer === forwarded || !peer.enabled)
      ? relation(state, me.networkId, theirs)
      : judge(to, known, me.internetAllowed, home?.egress === "peer")
  const vps = [...state.networks.flatMap((n) => [n.server_ip, n.server_ip6]), ...vpsAddresses]
  const outside = !peer && !found.network && !within(vps)
  const has6 = outside ? speaks6Outside(state, me.networkId, me) : speaks6(state, me.networkId, me)
  const inside = net.v6 && !has6 ? "no6" : !forwarded && within(vps) ? "vps" : kind
  const refused =
    !!peer && ["open", "replies", "unlinked"].includes(inside) && refuses(peer, state, me.networkId, me, net.v6)
  const tunnel =
    me.routing === "full" ||
    within([
      ...me.extra.filter(isPrefix),
      ...(me.routing === "split" ? Object.values(splitRoutes(state, me.networkId, me.id)).flat() : []),
    ])
  const end = { ...found, ...(refused && { refused }) }
  if (!tunnel) return { ...end, way: "own", inside }
  // on its way through the VPS to a peer, it does not touch the internet
  return { ...end, internet: found.internet && !peer, way: inside }
}
