import { describe, expect, it } from "vitest"

import type { Network, Peer } from "@/lib/api"
import { bridges, bridgeSetup, comboSetup, homeSetup } from "@/lib/scenarios"

const net = (id: string, egress: string, over: Partial<Network> = {}) =>
  ({ id, name: id, egress, isolate: false, ...over }) as Network
const peer = (id: string, network_id: string, over: Partial<Peer> = {}) =>
  ({
    id,
    name: id,
    network_id,
    enabled: true,
    routed_subnets: [],
    public_prefixes: [],
    public_ipv4: "",
    ...over,
  }) as unknown as Peer
const lan = { routed_subnets: ["192.168.1.0/24"] }
const state = (networks: Network[], peers: Peer[], over = {}) => ({
  networks,
  peers,
  links: [] as [string, string][],
  one_way: [] as [string, string][],
  ...over,
})
const all = () => true
const none = () => false
const done = (s: { steps: { done: boolean }[] }) => s.steps.map((x) => x.done)

describe("scenarios", () => {
  it("start with the network", () => {
    const empty = state([], [])
    expect(done(homeSetup(empty, all))).toEqual([false, false, false])
    expect(done(bridgeSetup(empty, all))).toEqual([false, false, false])
    expect(done(comboSetup(empty, all))).toEqual([false, false, false, false])
  })
  it("are done only once everyone has connected", () => {
    const s = state([net("main", "nat")], [peer("router", "main", { public_ipv4: "auto" })])
    expect(homeSetup(s, none)).toMatchObject({ done: false, home: { id: "router" } })
    expect(homeSetup(s, all).done).toBe(true)
  })
  it("take the peer with the IPv4 for the home router", () => {
    const s = state(
      [net("main", "nat")],
      [peer("lab", "main", { public_prefixes: ["2001:db8::/56"] }), peer("router", "main", { public_ipv4: "auto" })],
    )
    expect(homeSetup(s, all).home?.id).toBe("router")
  })
  it("prefer the bridge that works and has the most sites", () => {
    const s = state(
      [net("empty", "none"), net("knx", "none", { isolate: true }), net("atios", "none")],
      [
        peer("a", "atios", lan),
        peer("b", "atios", lan),
        peer("c", "knx", lan),
        peer("d", "knx", lan),
        peer("e", "knx", lan),
      ],
    )
    expect(bridges(s).map((n) => n.id)).toEqual(["atios", "empty", "knx"])
    expect(bridgeSetup(s, all).done).toBe(true)
    // sites that can't reach each other are not bridged, however many there are
    expect(bridgeSetup(s, all, "knx")).toMatchObject({ done: false, network: { id: "knx" } })
  })
  it("count sites next to the home router, or in a private network that may reach it", () => {
    const nets = [net("main", "nat"), net("atios", "none")]
    const peers = [peer("router", "main", { public_ipv4: "auto", ...lan }), peer("site", "atios", lan)]
    expect(comboSetup(state(nets, peers), all).sites).toEqual([])
    expect(comboSetup(state(nets, peers, { one_way: [["main", "atios"]] }), all).sites).toEqual([])
    expect(comboSetup(state(nets, peers, { one_way: [["atios", "main"]] }), all).done).toBe(true)
    const near = [peers[0], peer("shop", "main", { ...lan, no_internet: true }), peer("cabin", "main", lan)]
    expect(comboSetup(state(nets, near), all).sites.map((p) => p.id)).toEqual(["shop"])
    // a site that is there but can't reach the others says why it is not done
    const closed = comboSetup(state([net("main", "nat", { isolate: true })], near), all)
    expect(closed).toMatchObject({ done: false, sites: [{ id: "shop" }] })
    expect(closed.steps.find((s) => !s.done)?.text).toContain("Isolate peers")
  })
})
