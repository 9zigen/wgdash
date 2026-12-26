import { describe, expect, it } from "vitest"

import type { Network, Peer } from "@/lib/api"
import {
  describePaths,
  gets,
  internetOf,
  isEmpty,
  publicIn,
  sitesIn,
  standing,
  waitsFor,
  withoutInternet,
} from "@/lib/traffic-paths"

const net = (id: string, over: Partial<Network> = {}) =>
  ({ id, name: id, isolate: false, egress: "none", exit_peer_id: "", ...over }) as Network
const peer = (id: string, network_id: string, over: Partial<Peer> = {}) =>
  ({
    id,
    name: id,
    network_id,
    enabled: true,
    routed_subnets: [],
    public_prefixes: [],
    public_ipv4_resolved: "",
    ...over,
  }) as unknown as Peer

const main = net("main", { egress: "nat" })
const atios = net("atios", { egress: "peer", exit_peer_id: "jeho" })
const knx = net("knx", { isolate: true })
const state = {
  settings: { wan_iface: "", wan_detected: "eth0" },
  networks: [main, atios, knx],
  peers: [
    peer("gate", "main", { public_ipv4_resolved: "203.0.113.7", routed_subnets: ["10.0.5.0/24"] }),
    peer("old", "main", { enabled: false, routed_subnets: ["10.0.6.0/24"], public_prefixes: ["2001:db8::/64"] }),
    peer("jeho", "atios"),
  ],
  links: [] as [string, string][],
  one_way: [["main", "atios"]] as [string, string][],
}

describe("standing", () => {
  it("tells the ways between two networks apart", () => {
    expect(standing(state, main, atios)).toBe("forth")
    expect(standing(state, atios, main)).toBe("back")
    expect(standing(state, main, knx)).toBe("none")
    expect(standing({ links: [["main", "knx"]], one_way: [] }, knx, main)).toBe("both")
  })
  it("knows whether a network's own peers reach each other", () => {
    expect(standing(state, main, main)).toBe("own")
    expect(standing(state, knx, knx)).toBe("isolated")
  })
  it("counts only ways that open connections", () => {
    expect((["both", "forth", "own"] as const).every(gets)).toBe(true)
    expect((["back", "none", "isolated"] as const).some(gets)).toBe(false)
  })
})

describe("what is in a network", () => {
  it("leaves out peers that are turned off", () => {
    expect(sitesIn(state, main).map((p) => p.id)).toEqual(["gate"])
    expect(publicIn(state, main).map((p) => p.id)).toEqual(["gate"])
  })
  it("knows a network without active peers", () => {
    expect(isEmpty(state, knx)).toBe(true)
    expect(isEmpty(state, main)).toBe(false)
    expect(isEmpty({ ...state, peers: [peer("a", "knx", { enabled: false })] }, knx)).toBe(true)
  })
  it("tells who doesn't use the network's internet, and only where there is some", () => {
    const peers = [
      peer("full", "main", { internet: "vps" }),
      peer("split", "main", { internet: "local" }),
      peer("off", "main", { internet: "local", no_internet: true }),
      // its own list sends everything into the tunnel
      peer("stuck", "main", { internet: "blocked", no_internet: true }),
      peer("c", "knx", { internet: "local", no_internet: true }),
    ]
    const { own, none } = withoutInternet({ ...state, peers }, main)
    expect(own.map((p) => p.id)).toEqual(["split", "off"])
    expect(none.map((p) => p.id)).toEqual(["stuck"])
    expect(withoutInternet({ ...state, peers }, knx)).toEqual({ own: [], none: [] })
  })
  it("leaves out the exit peer, which is the internet of the others", () => {
    const peers = [
      // a site has the VPN's internet switched off, and can still be the exit
      peer("jeho", "atios", { internet: "exit-node", no_internet: true }),
      peer("stuck", "atios", { internet: "blocked", no_internet: true }),
    ]
    const { own, none } = withoutInternet({ ...state, peers }, atios)
    expect(own).toEqual([])
    expect(none.map((p) => p.id)).toEqual(["stuck"])
  })
})

describe("internetOf", () => {
  const withPeers = (...peers: Peer[]) => ({ ...state, peers })

  it("names the way to the internet", () => {
    expect(internetOf(state, main)).toMatchObject({ open: true, text: "Through the VPS (NAT)" })
    expect(internetOf(state, atios)).toMatchObject({ open: true, text: "Through jeho", exit: { id: "jeho" } })
    expect(internetOf(state, knx)).toEqual({ open: false, text: "Not through this network" })
  })
  it("is blocked, both ways, when the VPS has no interface to the internet", () => {
    const cut = { ...state, settings: { wan_iface: "", wan_detected: "" } }
    expect(internetOf(cut, main)).toMatchObject({ open: false, fault: { settings: true } })
    expect(publicIn(cut, main)).toEqual([])
    expect(internetOf({ ...state, settings: { wan_iface: "ens3", wan_detected: "" } }, main).open).toBe(true)
  })
  it("knows when nobody uses it", () => {
    const split = peer("split", "main", { internet: "local" })
    expect(internetOf(withPeers(split), main)).toMatchObject({ open: true, unused: true })
    expect(internetOf(withPeers(split, peer("full", "main", { internet: "vps" })), main).unused).toBe(false)
    expect(internetOf(withPeers(), main).unused).toBe(true)
  })
  it("is blocked without a working exit peer, like on the server", () => {
    const off = peer("jeho", "atios", { enabled: false })
    expect(internetOf(withPeers(off), atios)).toEqual({
      open: false,
      text: "Blocked: jeho is turned off",
      fault: { peer: off },
      exit: off,
    })
    expect(internetOf(withPeers(), atios)).toMatchObject({ open: false, text: "Blocked: no exit peer", fault: {} })
    // closed on purpose is not a fault
    expect(internetOf(state, knx).fault).toBeUndefined()
  })
  it("is closed when it is switched off for every peer that could use it", () => {
    const off = peer("a", "atios", { no_internet: true })
    expect(internetOf(withPeers(peer("jeho", "atios"), off), atios).open).toBe(false)
    expect(internetOf(withPeers(peer("jeho", "atios"), off, peer("b", "atios")), atios).open).toBe(true)
    // nobody there yet: the way is open
    expect(internetOf(withPeers(), main).open).toBe(true)
  })
})

describe("waitsFor", () => {
  const split = (id: string, network: string) => peer(id, network, { effective_routing: "split" })
  const full = peer("full", "main", { effective_routing: "full" })
  const withPeers = (...peers: Peer[]) => ({ ...state, peers })

  it("names who needs the new config of a new link", () => {
    const one = withPeers(full, split("hq", "atios"))
    expect(waitsFor(one, ["atios|main"], main, atios)).toBe("once hq has its new config")
    expect(waitsFor(one, ["atios|main"], atios, main)).toBe("once hq has its new config")
    const custom = peer("mac", "main", { effective_routing: "custom" })
    expect(waitsFor(withPeers(custom, split("hq", "atios")), ["atios|main"], main, atios)).toBe(
      "once mac and hq have their new config",
    )
    const three = withPeers(split("a", "main"), split("b", "main"), split("c", "atios"))
    expect(waitsFor(three, ["atios|main"], main, atios)).toBe("once 3 devices have their new config")
  })
  it("is nothing for other links, or when every device knows the way", () => {
    expect(waitsFor(withPeers(split("hq", "atios")), [], main, atios)).toBeUndefined()
    expect(waitsFor(withPeers(split("hq", "atios")), ["atios|knx"], main, atios)).toBeUndefined()
    expect(waitsFor(withPeers(full), ["atios|main"], main, atios)).toBeUndefined()
  })
  it("is part of the summary", () => {
    expect(describePaths(withPeers(full, split("hq", "atios")), main, ["atios|main"])).toContain(
      "Can connect to atios. The link with atios works once hq has its new config.",
    )
  })
})

describe("describePaths", () => {
  it("says it all in words", () => {
    expect(describePaths(state, main)).toBe(
      "Internet: through the VPS (NAT). Can connect to atios. Reaches the LANs behind gate. The internet can reach gate.",
    )
    expect(describePaths(state, atios)).toBe("Internet: through jeho. Can only reply to main.")
    expect(describePaths(state, knx)).toBe(
      "No active peers. Internet: not through this network. Its peers can't reach each other.",
    )
    const off = { ...state, peers: [peer("jeho", "atios", { enabled: false }), peer("b", "atios")] }
    expect(describePaths(off, atios)).toBe("Internet blocked: jeho is turned off. Can only reply to main.")
  })
})
