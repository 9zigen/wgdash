import { describe, expect, it } from "vitest"

import { changes, describeChanges, reachesWith, reason } from "@/lib/access"
import type { Network, Peer } from "@/lib/api"
import { type Links, setWay } from "@/lib/links"

const net = (id: string, over: Partial<Network> = {}) => ({ id, name: id, isolate: false, ...over }) as Network
const peer = (id: string, network_id: string, address: string, over: Partial<Peer> = {}) =>
  ({
    id,
    name: id,
    network_id,
    address,
    enabled: true,
    effective_routing: "split",
    client_allowed_ips: [],
    ...over,
  }) as Peer

/** With what the server would say about who reaches whom. */
function setup(networks: Network[], peers: Peer[], links: Links) {
  const state = { networks, peers, ...links }
  for (const a of peers) a.reaches = peers.filter((b) => reachesWith(state, links, a, b)).map((b) => b.id)
  return state
}
const custom = (...client_allowed_ips: string[]) => ({ effective_routing: "custom" as const, client_allowed_ips })
const oneWay: Links = { links: [], one_way: [["main", "atios"]] }
const base = () => [
  peer("mac", "main", "10.8.0.2"),
  peer("jeho", "atios", "10.9.0.2"),
  peer("janick", "atios", "10.9.0.3"),
  peer("roin", "knx", "10.10.0.2"),
  peer("pve", "knx", "10.10.0.4"),
]
const nets = [net("main"), net("atios"), net("knx", { isolate: true })]

describe("reason", () => {
  const s = setup(nets, base(), oneWay)
  const [mac, jeho, janick, roin, pve] = s.peers

  it("tells both ways, one way and the way back apart", () => {
    expect(reason(s, jeho, janick)).toMatchObject({ way: "both", fixes: [] })
    expect(reason(s, mac, jeho)).toMatchObject({ way: "forth", fixes: [] })
    expect(reason(s, jeho, mac)).toMatchObject({ way: "back", stop: "vps" })
  })
  it("offers the link that is missing, in the right direction", () => {
    expect(reason(s, jeho, mac).fixes).toMatchObject([{ kind: "link", from: { id: "atios" }, to: { id: "main" } }])
    expect(reason(s, mac, roin).text).toContain("No link from main to knx.")
  })
  it("says which device needs its new config before a new link works", () => {
    const peers = base()
    peers[2] = { ...peers[2], ...custom("10.8.0.0/24") }
    const t = setup(nets, peers, oneWay)
    const [mac, jeho, janick] = t.peers
    const linked = ["atios|main"]
    expect(reason(t, mac, jeho).late).toEqual([])
    expect(reason(t, mac, jeho, linked).text).toContain("Both need their new config first.")
    // a list made by hand has the address already
    expect(reason(t, mac, janick, linked).text).toContain("mac needs its new config first.")
    // within one network nothing is new
    expect(reason(t, jeho, janick, linked).late).toEqual([])
  })
  it("does not offer a link for an isolated network", () => {
    expect(reason(s, roin, pve)).toMatchObject({
      way: "none",
      stop: "vps",
      fixes: [{ kind: "isolate", network: { id: "knx" } }],
    })
  })
  it("finds the list that leaves the other one out", () => {
    const peers = base()
    peers[0] = { ...peers[0], ...custom("10.9.0.2/32") }
    peers[2] = { ...peers[2], ...custom("10.9.0.0/24") }
    const t = setup(nets, peers, oneWay)
    expect(reason(t, t.peers[0], t.peers[1]).way).toBe("forth")
    const r = reason(t, t.peers[0], t.peers[2])
    expect(r).toMatchObject({ way: "none", stop: "start" })
    expect(r.fixes.map((f) => f.kind === "peer" && f.peer.id)).toEqual(["mac", "janick"])
    // one button alone would not do it
    expect(r.text).toContain("Needs both changes.")
    expect(reason(s, jeho, mac).text).not.toContain("Needs")
    // the one that starts lists it, and the other side drops it
    peers[0] = { ...peers[0], ...custom("10.9.0.0/24") }
    const u = setup(nets, peers, oneWay)
    expect(reason(u, u.peers[0], u.peers[2])).toMatchObject({
      stop: "end",
      fixes: [{ kind: "peer", peer: { id: "janick" } }],
    })
  })
})

describe("changes", () => {
  const s = setup(nets, base(), oneWay)
  it("shows what a tick would open, and what taking it back would close", () => {
    const open = changes(s, setWay(s, "atios", "main", true))
    expect([...open.gained]).toEqual(["jeho>mac", "janick>mac"])
    expect(open.lost.size).toBe(0)
    expect(describeChanges(s, open)).toBe("jeho and janick could then connect to mac.")
    expect(describeChanges(s, open, true)).toBe("jeho and janick can now connect to mac.")
    const closed = changes(s, setWay(s, "main", "atios", false))
    expect(describeChanges(s, closed)).toBe("mac could no longer connect to jeho and janick.")
  })
  it("leaves out peers that would not notice", () => {
    const peers = base().map((p) =>
      p.id === "jeho" ? { ...p, enabled: false } : p.id === "janick" ? { ...p, ...custom("10.9.0.0/24") } : p,
    )
    const t = setup(nets, peers, oneWay)
    expect(describeChanges(t, changes(t, setWay(t, "atios", "main", true)))).toContain("No peer would notice")
  })
})
