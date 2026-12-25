import type { AppState, Network, Peer } from "@/lib/api"
import { allows } from "@/lib/links"

// How far along the common setups are, read from the networks and peers that exist.

type State = Pick<AppState, "networks" | "peers" | "links" | "one_way">

export interface Step {
  text: string
  done: boolean
}

export interface Setup {
  /** The network it is built in. Without one, nothing else can be added yet. */
  network?: Network
  home?: Peer
  sites: Peer[]
  steps: Step[]
  done: boolean
}

const setup = (parts: Omit<Setup, "done">): Setup => ({ ...parts, done: parts.steps.every((s) => s.done) })

/** Whether a peer has ever been connected. */
type Connected = (p: Peer) => boolean

const isSite = (p: Peer) => p.routed_subnets.length > 0
const isHome = (p: Peer) => !!p.public_ipv4 || p.public_prefixes.length > 0

/** The peer that has the VPS's public address. The one with the IPv4 counts first: there is only one. */
const homeOf = (state: State) => state.peers.find((p) => p.public_ipv4) ?? state.peers.find(isHome)

/** The network a home router is in, or would go into. */
const natOf = (state: State, home?: Peer) =>
  state.networks.find((n) => n.id === home?.network_id) ?? state.networks.find((n) => n.egress === "nat")

export function homeSetup(state: State, connected: Connected): Setup {
  const home = homeOf(state)
  const network = natOf(state, home)
  return setup({
    network,
    home,
    sites: [],
    steps: [
      {
        text: network ? `Network with internet: ${network.name}` : "A network with internet through the VPS",
        done: !!network,
      },
      { text: home ? `Home router: ${home.name}` : "The home router, with the VPS's public address", done: !!home },
      { text: "Router connected", done: !!home && connected(home) },
    ],
  })
}

/** The networks that can bridge LANs, the most complete one first. */
export function bridges(state: State): Network[] {
  const sites = (n: Network) => state.peers.filter((p) => p.network_id === n.id && isSite(p)).length
  return state.networks
    .filter((n) => n.egress === "none")
    .sort((a, b) => +a.isolate - +b.isolate || sites(b) - sites(a))
}

export function bridgeSetup(state: State, connected: Connected, networkId?: string): Setup {
  const all = bridges(state)
  const network = all.find((n) => n.id === networkId) ?? all[0]
  const sites = state.peers.filter((p) => p.network_id === network?.id && isSite(p))
  return setup({
    network,
    sites,
    steps: [
      { text: network ? `Private network: ${network.name}` : "A private network, without internet", done: !!network },
      // only worth a line when it is in the way
      ...(network?.isolate ? [{ text: `Isolate peers turned off for ${network.name}`, done: false }] : []),
      { text: sites.length > 2 ? `${sites.length} sites` : "Two sites with their LANs", done: sites.length > 1 },
      { text: "Every site connected", done: sites.length > 1 && sites.every(connected) },
    ],
  })
}

/** A home router and bridged sites. The sites are in its network, or in a private one linked to it. */
export function comboSetup(state: State, connected: Connected): Setup {
  const home = homeOf(state)
  const network = natOf(state, home)
  const reaches = (p: Peer) => {
    if (p.network_id === network?.id) return p.no_internet
    const own = state.networks.find((n) => n.id === p.network_id)
    return !!network && own?.egress === "none" && allows(state, own.id, network.id)
  }
  const sites = state.peers.filter((p) => p.id !== home?.id && isSite(p) && reaches(p))
  return setup({
    network,
    home,
    sites,
    steps: [
      {
        text: network ? `Network with internet: ${network.name}` : "A network with internet through the VPS",
        done: !!network,
      },
      { text: home ? `Home router: ${home.name}` : "The home router, with the VPS's public address", done: !!home },
      ...(network?.isolate ? [{ text: `Isolate peers turned off for ${network.name}`, done: false }] : []),
      {
        text: sites.length > 1 ? `${sites.length} sites without internet` : "A site without internet",
        done: sites.length > 0,
      },
      { text: "Everyone connected", done: !!home && sites.length > 0 && [home, ...sites].every(connected) },
    ],
  })
}
