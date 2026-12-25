import { describe, expect, it } from "vitest"

import type { Network, Peer } from "@/lib/api"
import { badPrefixes, isPrefix, lanClosed, splitRoutes, traffic, visitorFor } from "@/lib/peer-traffic"

const net = (id: string, cidr: string, over: Partial<Network> = {}) =>
  ({ id, name: id, cidr, cidr6: "", isolate: false, ...over }) as Network
const peer = (id: string, network_id: string, over: Partial<Peer> = {}) =>
  ({ id, name: id, network_id, enabled: true, routed_subnets: [], public_prefixes: [], ...over }) as unknown as Peer

const main = net("main", "10.8.0.0/24")
const knx = net("knx", "10.10.0.0/24", { isolate: true })
const router = peer("router", "main", { routed_subnets: ["10.0.5.0/24"] })
const state = (over = {}) => ({
  networks: [main, knx],
  peers: [router, peer("mac", "main"), peer("roin", "knx", { routed_subnets: ["192.168.7.0/24"] }), peer("pve", "knx")],
  links: [] as [string, string][],
  one_way: [["main", "knx"]] as [string, string][],
  ...over,
})

describe("isPrefix", () => {
  it.each(["10.0.0.0/8", "192.168.21.114", "0.0.0.0/0", "fd00:1::/64", "::/0", "::ffff:1.2.3.4"])("takes %s", (s) =>
    expect(isPrefix(s)).toBe(true),
  )
  it.each([
    "garbage",
    "10.0.0/8",
    "10.0.0.256",
    "10.0.0.0/33",
    "10.0.0.0/",
    "10.0.0.0.",
    "fd00::/129",
    "fd00:::1",
    "1/2/3",
  ])("refuses %s", (s) => expect(isPrefix(s)).toBe(false))
})

describe("badPrefixes", () => {
  it("waits for the entry being typed", () => {
    expect(badPrefixes("nope, 192.168.", true)).toEqual(["nope"])
    expect(badPrefixes("nope, 192.168. ", true)).toEqual(["nope", "192.168."])
    expect(badPrefixes("nope, 192.168.", false)).toEqual(["nope", "192.168."])
  })
})

describe("who can reach the LAN", () => {
  it("shows a plain device from a network that may connect", () => {
    expect(visitorFor(state(), "knx", "pve")?.id).toBe("mac")
  })
  it("finds nobody in an isolated network that is linked only outwards", () => {
    const s = state({ one_way: [["knx", "main"]] })
    expect(visitorFor(s, "knx", "pve")).toBeUndefined()
    expect(lanClosed(s, "knx")).toBe(true)
  })
  it("is not closed just because there are no other peers yet", () => {
    expect(lanClosed(state({ peers: [] }), "main")).toBe(false)
    expect(lanClosed(state({ peers: [] }), "knx")).toBe(false)
  })
})

describe("splitRoutes", () => {
  it("tells apart what the peer can open, only answer, or not reach", () => {
    expect(splitRoutes(state(), "knx", "pve")).toMatchObject({
      open: [],
      replies: ["10.8.0.0/24", "10.0.5.0/24"],
      isolated: ["10.10.0.0/24"], // and not the LAN behind roin
    })
    expect(splitRoutes(state(), "main", "mac").open).toEqual([
      "10.8.0.0/24",
      "10.0.5.0/24",
      "10.10.0.0/24",
      "192.168.7.0/24",
    ])
  })
  it("includes IPv6 networks and public prefixes", () => {
    const s = state({
      networks: [{ ...main, cidr6: "fd00::/64" }],
      peers: [peer("home", "main", { public_prefixes: ["2001:db8::/56"] })],
    })
    expect(splitRoutes(s, "main").open).toEqual(["10.8.0.0/24", "fd00::/64", "2001:db8::/56"])
  })
})

describe("traffic", () => {
  const custom = (extra: string[], internet = true) => traffic(state(), "main", "mac", "custom", extra, internet)

  it("leaves the internet alone in split tunnel", () => {
    expect(traffic(state(), "main", "mac", "split", [], true).internet).toBe("own")
  })
  it("sends all internet through the VPN only for the whole default route", () => {
    expect(custom(["0.0.0.0/0"]).internet).toBe("vpn")
    expect(custom(["0.0.0.0/1", "128.0.0.0/1"]).internet).toBe("vpn")
    expect(custom(["::/0"]).internet).toBe("v6")
    const half = custom(["0.0.0.0/1"])
    expect(half.internet).toBe("own")
    expect(half.routes.open).toEqual(["0.0.0.0/1"])
  })
  it("knows when nothing gets out", () => {
    expect(custom(["0.0.0.0/0"], false).internet).toBe("blocked")
    expect(custom(["10.0.5.0/24"], false).internet).toBe("own")
  })
  it("skips what is not a network, and lists nothing twice", () => {
    expect(custom(["garbage", "10.0.5.0/24"]).routes.open).toEqual(["10.0.5.0/24"])
    expect(traffic(state(), "main", "mac", "split", ["10.0.5.0/24"], true).routes.open).toHaveLength(4)
  })
  it("judges a typed network by the one around it", () => {
    const t = (extra: string[], internet = false, s = state()) =>
      traffic(s, "knx", "pve", "custom", extra, internet).routes
    expect(t(["10.8.0.0/24", "10.0.5.7/32"]).replies).toEqual(["10.8.0.0/24", "10.0.5.7/32"])
    expect(t(["10.10.0.2", "192.168.7.4"]).isolated).toEqual(["10.10.0.2", "192.168.7.4"])
    expect(t(["10.8.0.2"], false, state({ one_way: [] })).unlinked).toEqual(["10.8.0.2"])
    expect(t(["192.168.50.0/24", "fd12::/64"]).unknown).toEqual(["192.168.50.0/24", "fd12::/64"])
    expect(t(["1.1.1.1/32"]).blocked).toEqual(["1.1.1.1/32"])
    expect(t(["1.1.1.1/32"], true).open).toEqual(["1.1.1.1/32"])
  })
  it("takes a wider range for the best network in it", () => {
    expect(custom(["10.0.0.0/8"]).routes.open).toEqual(["10.0.0.0/8"])
  })
  it("gives an exit peer the benefit of the doubt", () => {
    const s = state({ networks: [{ ...main, egress: "peer" }, knx] })
    expect(traffic(s, "main", "mac", "custom", ["192.168.50.0/24"], true).routes.open).toEqual(["192.168.50.0/24"])
  })
})
