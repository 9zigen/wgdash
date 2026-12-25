import { describe, expect, it } from "vitest"

import type { Network, Peer } from "@/lib/api"
import { type From, lanClosed, lookUp, splitRoutes, trace, traffic, visitorFor } from "@/lib/peer-traffic"
import { verdict } from "@/lib/verdict"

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

describe("who can reach the LAN", () => {
  it("shows a plain device from a network that may connect", () => {
    expect(visitorFor(state(), "knx", "pve")?.peer.id).toBe("mac")
  })
  it("knows whom a custom list lets in", () => {
    const mac = peer("mac", "main", { address: "10.8.0.3" })
    const nas = peer("nas", "main", { address: "10.8.0.9" })
    const s = state({ peers: [mac, nas] })
    expect(visitorFor(s, "knx", "pve", ["10.8.0.9/32"])).toEqual({ peer: nas, accepted: true })
    expect(visitorFor(s, "knx", "pve", ["10.10.0.0/24"])).toEqual({ peer: mac, accepted: false })
    expect(visitorFor(s, "knx", "pve", ["0.0.0.0/0"])?.accepted).toBe(true)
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
    const six = state({ networks: [{ ...main, cidr6: "fd08::/64" }, knx] })
    expect(traffic(six, "main", "mac", "custom", ["::/0"], true).internet).toBe("v6")
    // IPv4 has nothing to do with it, whether IPv6 gets out or not
    expect(traffic(six, "main", "mac", "custom", ["::/0"], false).internet).toBe("v6blocked")
    expect(custom(["::/0"]).internet).toBe("v6blocked")
    const half = custom(["0.0.0.0/1"])
    expect(half.internet).toBe("own")
    // with the private networks in that half
    expect(half.routes.open).toEqual(["10.8.0.0/24", "10.0.5.0/24", "10.10.0.0/24", "0.0.0.0/1"])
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
    expect(t(["192.168.50.0/24"]).unknown).toEqual(["192.168.50.0/24"])
    expect(t(["fd12::/64"]).no6).toEqual(["fd12::/64"])
    expect(t(["1.1.1.1/32"]).blocked).toEqual(["1.1.1.1/32"])
    expect(t(["1.1.1.1/32"], true).open).toEqual(["1.1.1.1/32"])
  })
  it("takes a wider range apart: some of it may be out of reach", () => {
    const s = state({ networks: [main, knx, net("lab", "10.20.0.0/24")] })
    expect(traffic(s, "main", "mac", "custom", ["10.0.0.0/8"], true).routes).toMatchObject({
      open: ["10.8.0.0/24", "10.0.5.0/24", "10.10.0.0/24"],
      unlinked: ["10.20.0.0/24"],
    })
  })
  it("shows a closed network inside a public range", () => {
    const s = state({
      networks: [main, knx, net("lab", "10.20.0.0/24")],
      peers: [peer("bench", "lab", { public_prefixes: ["203.0.113.8/29"] })],
    })
    expect(traffic(s, "main", "mac", "custom", ["203.0.113.0/24"], true).routes).toMatchObject({
      open: ["203.0.113.0/24"],
      unlinked: ["203.0.113.8/29"],
    })
  })
  it("shows the private networks a default route takes along", () => {
    expect(custom(["0.0.0.0/0"]).routes.open).toEqual(traffic(state(), "main", "mac", "full", [], true).routes.open)
  })
  it("gives an exit peer the benefit of the doubt", () => {
    const s = state({ networks: [{ ...main, egress: "peer" }, knx] })
    expect(traffic(s, "main", "mac", "custom", ["192.168.50.0/24"], true).routes.open).toEqual(["192.168.50.0/24"])
  })
})

const full = state({
  networks: [
    { ...main, server_ip: "10.8.0.1" },
    { ...knx, server_ip: "10.10.0.1" },
    { ...net("lab", "10.20.0.0/24"), server_ip: "10.20.0.1" },
  ],
  peers: [
    peer("router", "main", { address: "10.8.0.2", routed_subnets: ["10.0.5.0/24"] }),
    peer("mac", "main", { address: "10.8.0.3" }),
    peer("phone", "main", { address: "10.8.0.4", enabled: false }),
    peer("roin", "knx", { address: "10.10.0.2", routed_subnets: ["192.168.7.0/24"] }),
    peer("pve", "knx", { address: "10.10.0.4", routed_subnets: ["192.168.21.0/24"] }),
    peer("bench", "lab", { address: "10.20.0.2", public_prefixes: ["2001:db8:200::/56"] }),
  ],
})
const mac: From = {
  id: "mac",
  networkId: "main",
  address: "10.8.0.3",
  behind: [],
  routing: "split",
  extra: [],
  internetAllowed: false,
}
const pve: From = { ...mac, id: "pve", networkId: "knx", address: "10.10.0.4", behind: ["192.168.21.0/24"] }

describe("trace", () => {
  const from = (me: From, to: string, over: Partial<From> = {}, s = full) => trace(s, { ...me, ...over }, to)
  const custom = (...extra: string[]) => ({ routing: "custom" as const, extra })
  const everything = { routing: "full" as const, internetAllowed: true }

  it("follows the links: one side opens the connection, the other can only reply", () => {
    expect(from(mac, "192.168.21.2")).toMatchObject({ way: "open", behind: true, peer: { id: "pve" } })
    expect(from(mac, "10.10.0.4")).toMatchObject({ way: "open", behind: false, peer: { id: "pve" } })
    expect(from(pve, "10.0.5.20")).toMatchObject({ way: "replies", behind: true, peer: { id: "router" } })
  })
  it("stops at the VPS in an isolated network, except for the VPS itself", () => {
    expect(from(pve, "10.10.0.2")?.way).toBe("isolated")
    expect(from(pve, "10.10.0.1")?.way).toBe("vps")
  })
  it("knows what stays out of the tunnel, and what would happen in it", () => {
    expect(from(mac, "1.1.1.1")).toMatchObject({ way: "own", internet: true })
    expect(from(mac, "10.20.0.5")).toMatchObject({ way: "own", inside: "unlinked", network: { id: "lab" } })
    expect(from(mac, "10.0.5.20", custom("10.10.0.0/24"))).toMatchObject({ way: "own", inside: "open" })
    expect(from(mac, "192.168.99.1")).toMatchObject({ way: "own", inside: "unknown", internet: false })
  })
  it("judges the address itself, not the wide range that let it in", () => {
    expect(from(mac, "10.20.0.5", custom("10.0.0.0/8"))?.way).toBe("unlinked")
    expect(from(mac, "10.0.5.20", custom("10.0.0.0/8"))?.way).toBe("open")
  })
  it("sends the internet through the VPS only when it is allowed out", () => {
    expect(from(mac, "1.1.1.1", everything)).toMatchObject({ way: "open", internet: true })
    expect(from(mac, "1.1.1.1", { routing: "full" })?.way).toBe("blocked")
  })
  it("needs an IPv6 address for IPv6", () => {
    expect(from(mac, "2606:4700::1", everything)?.way).toBe("no6")
    const six = { ...full, networks: full.networks.map((n) => ({ ...n, cidr6: n.id === "main" ? "fd08::/64" : "" })) }
    expect(from(mac, "2606:4700::1", everything, six)?.way).toBe("open")
    // the VPS knows that prefix, and has no link to it
    expect(from(mac, "2001:db8:200::1", everything, six)?.way).toBe("unlinked")
  })
  it("goes by the prefixes in the form, and not the saved ones", () => {
    const six = {
      ...full,
      networks: full.networks.map((n) => ({ ...n, cidr6: n.id === "main" ? "fd08::/64" : "" })),
      peers: full.peers.map((p) => (p.id === "bench" ? { ...p, public_prefixes: ["2001:db8:200::/56"] } : p)),
      links: [["main", "lab"]] as [string, string][],
    }
    const bench: From = { ...mac, id: "bench", networkId: "lab", address: "10.20.0.2" }
    expect(from(bench, "fd08::3", { prefixes: ["2001:db8:200::/56"] }, six)?.way).toBe("open")
    expect(from(bench, "fd08::3", {}, six)?.way).toBe("no6")
  })
  it("gets no IPv6 through an exit peer from a LAN address", () => {
    const s = { ...full, networks: full.networks.map((n) => (n.id === "main" ? { ...n, egress: "peer" as const } : n)) }
    expect(from(mac, "2606:4700::1", { ...everything, behind: ["fd12::/64"] }, s)?.way).toBe("no6")
    expect(from(mac, "2606:4700::1", { ...everything, behind: ["fd12::/64"] })?.way).toBe("open")
    // nor to a private address that nobody has, but the VPS itself answers
    expect(from(mac, "fd77::1", { ...everything, behind: ["fd12::/64"] }, s)?.way).toBe("no6")
    expect(trace(s, { ...mac, ...everything, behind: ["fd12::/64"] }, "2001:db8::1", ["2001:db8::1"])?.way).toBe("vps")
  })
  it("sees when the other side has left this network out", () => {
    const peers = full.peers.map((p) =>
      p.id === "pve" ? { ...p, effective_routing: "custom" as const, client_allowed_ips: ["10.10.0.0/24"] } : p,
    )
    expect(from(mac, "10.10.0.4", {}, { ...full, peers })).toMatchObject({ way: "open", refused: true })
    expect(from(mac, "10.10.0.4")?.refused).toBeUndefined()
    // and the map does not promise its LAN either
    const { routes } = traffic({ ...full, peers }, "main", "mac", "split", [], false, mac)
    expect(routes.refused).toEqual(["192.168.21.0/24"])
    expect(routes.open).not.toContain("192.168.21.0/24")
  })
  it("follows the VPS's own address to the peer it is forwarded to", () => {
    const peers = full.peers.map((p) => (p.id === "bench" ? { ...p, public_ipv4_resolved: "203.0.113.5" } : p))
    expect(from(mac, "203.0.113.5", everything, { ...full, peers })?.way).toBe("unlinked")
    expect(trace(full, { ...mac, ...everything }, "203.0.113.5", ["203.0.113.5"])?.way).toBe("vps")
  })
  it("stays home for its own address and LAN", () => {
    expect(from(pve, "10.10.0.4", everything)?.way).toBe("self")
    expect(from(pve, "127.0.0.1", everything)?.way).toBe("self")
    expect(from(pve, "192.168.21.2", everything)?.way).toBe("behind")
  })
  it("takes networks and names, but does not guess", () => {
    expect(from(mac, "10.0.5.0/24")?.way).toBe("open")
    expect(from(mac, "10.0.0.0/8")?.way).toBe("mixed")
    expect(from(mac, "10.0.5")).toBeUndefined()
    expect(from(mac, "224.0.0.1")).toBeUndefined()
    expect(lookUp(full, "PVE")).toBe("10.10.0.4")
    expect(lookUp(full, "lab")).toBe("10.20.0.0/24")
    expect(lookUp(full, "nas.local")).toBeUndefined()
    expect(lookUp(full, "10.0.5.20:8006")).toBe("10.0.5.20")
    expect(lookUp(full, "https://10.0.5.20:8006/#v1")).toBe("10.0.5.20")
    expect(lookUp(full, "[fd08::2]:443")).toBe("fd08::2")
    expect(lookUp(full, "fd08::2")).toBe("fd08::2")
  })

  const say = (me: From, to: string, over: Partial<From> = {}, off = false) =>
    verdict(from(me, to, over)!, { me: me.id!, custom: over.routing === "custom", single: !to.includes("/"), off })
  it("gives advice that works", () => {
    expect(say(mac, "10.0.5.20", custom("10.10.0.0/24"))).toContain("add its network to AllowedIPs")
    expect(say(pve, "10.0.5.20", custom("10.10.0.1/32"))).toContain("it could connect to pve, but not the other way")
    expect(say(pve, "10.10.0.2", custom("10.8.0.0/24"))).toContain("couldn't reach it anyway")
    expect(say(mac, "10.20.0.5")).toContain("“lab” is not linked")
    expect(say(mac, "10.20.0.5", custom("10.10.0.0/24"))).toContain("and add it to AllowedIPs here")
    // the VPS answers where the neighbours don't
    expect(say(pve, "10.10.0.1", custom("10.8.0.0/24"))).toContain("It is the VPS")
  })
  it("does not call the way open when the peer behind it is off and out of reach", () => {
    const peers = full.peers.map((p) =>
      p.id === "bench" ? { ...p, enabled: false, routed_subnets: ["192.168.9.0/24"] } : p,
    )
    expect(from(mac, "192.168.9.4", everything, { ...full, peers })?.way).toBe("unlinked")
  })
  it("says who is turned off, and keeps names as they are", () => {
    expect(say(mac, "10.8.0.4")).toBe("The way is open, but phone is turned off.")
    expect(say(pve, "10.8.0.4")).toBe("pve can't start a connection to phone, only reply to it. phone is turned off.")
    expect(say(mac, "10.10.0.4", {}, true)).toBe("mac is turned off. Once it is on: mac can connect to pve.")
  })
})
