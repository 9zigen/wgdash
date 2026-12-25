import { describe, expect, it } from "vitest"
import { allows, describeLink, type Links, newLanHint, newRoutesHint, setWay, takenBy } from "@/lib/links"

const none: Links = { links: [], one_way: [] }
/** [a to b, b to a] */
const ways = (l: Links) => [allows(l, "a", "b"), allows(l, "b", "a")]

describe("setWay", () => {
  it("opens one direction at a time", () => {
    const one = setWay(none, "a", "b", true)
    expect(ways(one)).toEqual([true, false])
    const both = setWay(one, "b", "a", true)
    expect(ways(both)).toEqual([true, true])
    expect(both.links).toHaveLength(1)
    expect(both.one_way).toEqual([])
  })

  it("closes one direction and keeps the other", () => {
    const both: Links = { links: [["b", "a"]], one_way: [] }
    const back = setWay(both, "a", "b", false)
    expect(ways(back)).toEqual([false, true])
    expect(setWay(back, "b", "a", false)).toEqual(none)
  })

  it("undoes one change without touching a later one", () => {
    const first = setWay(none, "a", "b", true)
    const second = setWay(first, "b", "a", true)
    expect(ways(setWay(second, "a", "b", false))).toEqual([false, true])
  })

  it("leaves other links and its input alone", () => {
    const before: Links = { links: [["a", "c"]], one_way: [["c", "b"]] }
    expect(setWay(before, "a", "b", true)).toEqual({
      links: [["a", "c"]],
      one_way: [
        ["c", "b"],
        ["a", "b"],
      ],
    })
    expect(before).toEqual({ links: [["a", "c"]], one_way: [["c", "b"]] })
  })
})

describe("describeLink", () => {
  const home = { id: "a", name: "home" }
  const guests = { id: "b", name: "guests" }
  const title = (l: Links) => describeLink(l, home, guests).title

  it("says who can connect, whichever box was ticked", () => {
    expect(title(none)).toBe("home and guests unlinked")
    expect(title(setWay(none, "a", "b", true))).toBe("home can connect to guests")
    expect(title(setWay(none, "b", "a", true))).toBe("guests can connect to home")
    expect(title({ links: [["b", "a"]], one_way: [] })).toBe("home and guests linked both ways")
  })
})

describe("newRoutesHint", () => {
  const peer = (name: string, effective_routing: "full" | "split" | "custom", over = {}) => ({
    name,
    network_id: "a",
    enabled: true,
    effective_routing,
    routed_subnets: [] as string[],
    site_nat: true,
    ...over,
  })

  it("says nothing when every peer already sends everything through the tunnel", () => {
    expect(newRoutesHint([peer("phone", "full")], "a", "b")).toBe("")
  })

  it("names a full-tunnel gateway, whose config lists the networks it masquerades", () => {
    const lan = { routed_subnets: ["192.168.50.0/24"] }
    const peers = [peer("proxmox", "full", lan), peer("router", "full", { ...lan, site_nat: false })]
    expect(newRoutesHint(peers, "a", "b")).toBe("Re-import the config on proxmox.")
  })

  it("names every peer when asked to", () => {
    const peers = ["a1", "a2", "a3", "a4"].map((n) => peer(n, "split"))
    expect(newRoutesHint(peers, "a", "b")).toBe("Re-import the config on a1, a2 and 2 more.")
    expect(newRoutesHint(peers, "a", "b", true)).toBe("Re-import the config on a1, a2, a3 and a4.")
  })

  it("names the peers that need a new route", () => {
    const peers = [
      peer("laptop", "split"),
      peer("camera", "split", { network_id: "b" }),
      peer("nas", "custom"),
      peer("off", "split", { enabled: false }),
      peer("elsewhere", "split", { network_id: "c" }),
    ]
    expect(newRoutesHint(peers, "a", "b")).toBe(
      "Re-import the config on laptop and camera. Add the other network to the custom routes of nas.",
    )
  })

  it("keeps a long list short", () => {
    const peers = ["p1", "p2", "p3", "p4", "p5"].map((n) => peer(n, "split"))
    expect(newRoutesHint(peers, "a", "b")).toBe("Re-import the config on p1, p2 and 3 more.")
  })
})

describe("newLanHint", () => {
  const peer = (
    id: string,
    network_id: string,
    effective_routing: "full" | "split" | "custom",
    ips: string[] = [],
  ) => ({
    id,
    name: id,
    network_id,
    enabled: true,
    effective_routing,
    client_allowed_ips: ips,
    routed_subnets: [] as string[],
    site_nat: true,
  })
  const state = (isolate = false, one_way: [string, string][] = [["main", "sites"]]) => ({
    links: [],
    one_way,
    networks: [
      { id: "main", isolate: false },
      { id: "sites", isolate },
    ],
    peers: [
      peer("pve", "sites", "split"),
      peer("office", "sites", "split"),
      peer("laptop", "main", "split"),
      peer("phone", "main", "full"),
      peer("nas", "main", "custom", ["10.8.0.0/24"]),
      peer("tv", "main", "custom", ["192.168.0.0/16"]),
    ],
  })
  const lan = ["192.168.21.0/24"]

  it("names the devices that don't know the way yet", () => {
    expect(newLanHint(state(), "sites", "pve", lan)).toBe(
      "Re-import the config on office and laptop. Add 192.168.21.0/24 to the custom routes of nas.",
    )
  })
  it("leaves out isolated neighbours and networks without a link", () => {
    expect(newLanHint(state(true), "sites", "pve", lan)).not.toContain("office")
    expect(newLanHint(state(true, []), "sites", "pve", lan)).toBe("")
  })
  it("says nothing when no network was added", () => {
    expect(newLanHint(state(), "sites", "pve", [])).toBe("")
  })
})

describe("takenBy", () => {
  const state = {
    networks: [{ name: "main", cidr: "10.8.0.0/24", cidr6: "" }],
    peers: [{ id: "lab", name: "lab", routed_subnets: ["192.168.1.0/24"], public_prefixes: [] }],
  }
  it("finds an overlap in either direction, but not with itself", () => {
    expect(takenBy(state, "192.168.1.128/25")).toBe("lab")
    expect(takenBy(state, "192.168.0.0/16")).toBe("lab")
    expect(takenBy(state, "10.0.0.0/8")).toBe("main")
    expect(takenBy(state, "192.168.1.0/24", "lab")).toBeUndefined()
    expect(takenBy(state, "192.168.2.0/24")).toBeUndefined()
  })
})
