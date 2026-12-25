import { describe, expect, it } from "vitest"
import type { AppState, ConnEvent, ConnLog, Network, Peer, Status } from "@/lib/api"
import {
  actionable,
  findProblems,
  peerDown,
  inPrefix,
  makeDiagnose,
  sourceKind,
  type Problem,
} from "@/lib/conn-problems"

const NOW = 1_800_000_000
const H = 3600
const D = 86400

const net: Network = { id: "n1", name: "Home", iface: "wg0", cidr: "10.8.0.0/24" } as Network

function peer(id: string, name: string, over: Partial<Peer> = {}): Peer {
  return { id, name, network_id: "n1", public_key: `key-${id}`, enabled: true, ...over } as Peer
}

const state = (...peers: Peer[]) => ({ networks: [net], peers }) as unknown as AppState

/** events in any order; the log lists them newest first, as the server does */
const log = (...events: ConnEvent[]): ConnLog => ({
  events: [...events].sort((a, b) => b.at - a.at),
  log_refused: true,
  limit: 1000,
  limit_min: 100,
  limit_max: 10000,
})

/** the live status: each peer's last handshake, seconds ago */
function status(handshakes: Record<string, { ago: number; endpoint?: string }> = {}): Status {
  const peers: Status["peers"] = {}
  for (const [id, h] of Object.entries(handshakes))
    peers[`key-${id}`] = { iface: "wg0", endpoint: h.endpoint ?? "", handshake: NOW - h.ago, rx: 0, tx: 0 }
  return { now: NOW, peers }
}

const ev = (e: Partial<ConnEvent> & Pick<ConnEvent, "at" | "kind">): ConnEvent => ({ iface: "wg0", ...e })
const connected = (p: Peer, at: number, endpoint = "203.0.113.7:51820") =>
  ev({ at, kind: "connected", peer_id: p.id, peer: p.name, network_id: "n1", endpoint })
const disconnected = (p: Peer, at: number, endpoint = "203.0.113.7:51820") =>
  ev({ at, kind: "disconnected", peer_id: p.id, peer: p.name, network_id: "n1", endpoint })
const refused = (at: number, endpoint: string, reason: ConnEvent["reason"], over: Partial<ConnEvent> = {}) =>
  ev({ at, kind: "rejected", reason, endpoint, network_id: "n1", first: at, count: 1, ...over })

function problems(l: ConnLog, s: AppState, st?: Status): Problem[] {
  return findProblems(l, s, st, makeDiagnose(l, s, st), NOW)
}

describe("inPrefix and sourceKind", () => {
  it("matches IPv4 prefixes", () => {
    expect(inPrefix("10.8.0.9", "10.8.0.0/24")).toBe(true)
    expect(inPrefix("10.8.1.9", "10.8.0.0/24")).toBe(false)
    expect(inPrefix("172.31.2.3", "172.16.0.0/12")).toBe(true)
    expect(inPrefix("1.2.3.4", "0.0.0.0/0")).toBe(true)
    expect(inPrefix("fe80::1", "10.0.0.0/8")).toBe(false)
  })

  it("offers a /24 only for a private address outside the VPN", () => {
    expect(sourceKind("192.168.88.15", net)).toEqual({ kind: "lan", suggest: "192.168.88.0/24" })
    expect(sourceKind("100.64.3.4", net)).toEqual({ kind: "lan", suggest: "100.64.3.0/24" })
    expect(sourceKind("10.8.0.5", net)).toEqual({ kind: "tunnel" })
    expect(sourceKind("8.8.8.8", net)).toEqual({ kind: "public" })
    expect(sourceKind("2001:db8::1", net)).toEqual({ kind: "other" })
  })
})

describe("makeDiagnose", () => {
  const phone = peer("p1", "Phone")

  it("puts a refusal from a peer's address on that peer", () => {
    const l = log(connected(phone, NOW - 2 * D), refused(NOW - H, "203.0.113.7:4000", "unknown-key"))
    const v = makeDiagnose(l, state(phone))(l.events[0])
    expect(v?.kind).toBe("near")
  })

  it("names a deleted peer by its old address", () => {
    const gone = connected(peer("old", "Laptop"), NOW - 3 * D, "198.51.100.2:51820")
    const l = log(gone, refused(NOW - H, "198.51.100.2:51820", "bad-mac"))
    const v = makeDiagnose(l, state(phone))(l.events[0])
    expect(v).toMatchObject({ kind: "gone", name: "Laptop" })
  })

  it("tells a scanner from a retrying client", () => {
    const one = refused(NOW - H, "192.0.2.1:1234", "bad-mac")
    const retry = refused(NOW - H, "192.0.2.2:1234", "bad-mac", { first: NOW - H - 60, count: 5 })
    const unknown = refused(NOW - H, "192.0.2.3:1234", "unknown-key")
    const l = log(one, retry, unknown)
    const d = makeDiagnose(l, state(phone))
    expect(d(one)?.kind).toBe("scan")
    expect(d(retry)?.kind).toBe("client")
    expect(d(unknown)?.kind).toBe("client")
  })
})

describe("findProblems", () => {
  const phone = peer("p1", "Phone")

  describe("old config", () => {
    const l = log(
      connected(phone, NOW - 3 * D),
      disconnected(phone, NOW - 2 * D),
      refused(NOW - H, "203.0.113.7:4000", "unknown-key"),
    )

    it("asks to re-import when the peer is offline", () => {
      const [p] = problems(l, state(phone), status({ p1: { ago: 2 * D } }))
      expect(p).toMatchObject({ kind: "old-config", action: "config", peer: phone })
    })

    it("blames another device when the peer is connected right now", () => {
      const ps = problems(l, state(phone), status({ p1: { ago: 30 } }))
      expect(ps).toHaveLength(1)
      expect(ps[0].kind).toBe("client")
      expect(ps[0].action).toBeUndefined()
      expect(ps[0].peer).toBeUndefined()
      expect(ps[0].fix).toMatch(/another device/)
    })

    it("only suggests it when the peer has moved to another address since", () => {
      const moved = ev({
        at: NOW - 2 * D + 60,
        kind: "roamed",
        peer_id: "p1",
        peer: "Phone",
        network_id: "n1",
        endpoint: "198.51.100.77:5000",
        from: "203.0.113.7:51820",
      })
      const ps = problems(log(...l.events, moved), state(phone), status({ p1: { ago: 2 * D } }))
      // the peer is down, so the likeliest fix is offered, without an "if"
      expect(ps[0]).toMatchObject({ kind: "maybe-old-config", peer: phone, action: "config" })
      expect(ps[0].fix).toBe("Phone has not connected for 1 d 23 h; if it cannot, re-import its config")
      // a "possibly" stays a watch, button or not
      expect(actionable(ps[0])).toBe(false)
      expect(ps[0].clears).toMatch(/^Clears when Phone connects/)
      expect(ps[0].cause).toMatch(/used another address since/)
    })

    it("only suggests it on a carrier-shared address", () => {
      const cgnat = log(
        connected(phone, NOW - 3 * D, "100.64.12.9:3412"),
        disconnected(phone, NOW - 2 * D, "100.64.12.9:3412"),
        refused(NOW - H, "100.64.12.9:4000", "unknown-key"),
      )
      const [p] = problems(cgnat, state(phone), status({ p1: { ago: 2 * D } }))
      expect(p.kind).toBe("maybe-old-config")
      expect(p.cause).toMatch(/carrier NAT/)
    })

    it("clears once the peer connects after the refusal", () => {
      const later = log(...l.events, connected(phone, NOW - 60))
      expect(problems(later, state(phone), status({ p1: { ago: 2 * D } }))).toEqual([])
    })
  })

  describe("gone quiet", () => {
    // three sessions a day apart, the last started five days ago and never ended
    const l = log(connected(phone, NOW - 7 * D), connected(phone, NOW - 6 * D), connected(phone, NOW - 5 * D))

    it("waits for the live status", () => {
      expect(problems(l, state(phone), undefined)).toEqual([])
    })

    it("is not shown while the peer is online", () => {
      expect(problems(l, state(phone), status({ p1: { ago: 30 } }))).toEqual([])
    })

    it("is shown for a peer silent far longer than usual", () => {
      const [p] = problems(l, state(phone), status({ p1: { ago: 5 * D } }))
      expect(p).toMatchObject({ kind: "quiet", peer: phone })
      expect(p.action).toBeUndefined()
    })

    it("skips a disabled peer", () => {
      const off = { ...phone, enabled: false }
      expect(problems(l, state(off), status({ p1: { ago: 5 * D } }))).toEqual([])
    })
  })

  describe("wrong source address", () => {
    const router = peer("r1", "Router")
    const dropped = (from: string) =>
      refused(NOW - H, "203.0.113.9:13231", "bad-source", { peer_id: "r1", peer: "Router", from })

    it("suggests the LAN for a private address", () => {
      const [p] = problems(log(dropped("192.168.88.15")), state(router), status())
      expect(p).toMatchObject({ kind: "source", action: "edit", suggest: "192.168.88.0/24" })
    })

    it("asks for NAT, not a route, for a public address", () => {
      const [p] = problems(log(dropped("8.8.8.8")), state(router), status())
      expect(p.kind).toBe("source")
      expect(p.action).toBeUndefined()
      expect(p.suggest).toBeUndefined()
      expect(p.fix).toMatch(/NAT/)
    })

    it("does not ask for NAT when the address is the one the peer connects from", () => {
      const [p] = problems(log(dropped("203.0.113.9")), state(router), status())
      expect(p.kind).toBe("source")
      expect(p.action).toBeUndefined()
      expect(p.fix).not.toMatch(/NAT/)
      expect(p.cause).toMatch(/internet address Router connects from/)
    })

    it("points at routing for an address of the VPN itself", () => {
      const [p] = problems(log(dropped("10.8.0.5")), state(router), status())
      expect(p.action).toBeUndefined()
      expect(p.fix).toMatch(/routing/)
    })

    it("ignores IPv6 link-local housekeeping", () => {
      expect(problems(log(dropped("fe80::1")), state(router), status())).toEqual([])
    })

    it("does not ask an unnamed sender to re-import its config", () => {
      const [p] = problems(log(refused(NOW - H, "192.0.2.50:5000", "bad-source", { from: "10.0.0.2" })), state(router))
      expect(p.kind).toBe("client")
      expect(p.fix).not.toMatch(/re-import/)
    })
  })

  it("leaves scans out and drops refusals older than a day", () => {
    const l = log(refused(NOW - H, "192.0.2.1:1234", "bad-mac"), refused(NOW - 2 * D, "192.0.2.3:1234", "unknown-key"))
    expect(problems(l, state(phone), status())).toEqual([])
  })

  describe("a quiet peer whose log says why", () => {
    const sessions = [connected(phone, NOW - 7 * D), connected(phone, NOW - 6 * D), connected(phone, NOW - 5 * D)]

    it("is an old config when its handshakes are refused since", () => {
      const l = log(...sessions, refused(NOW - 2 * D, "203.0.113.7:4000", "unknown-key"))
      const [p] = problems(l, state(phone), status({ p1: { ago: 5 * D } }))
      expect(p).toMatchObject({ kind: "old-config", action: "config" })
    })

    it("is a wrong source address when its last traffic was dropped for one", () => {
      const drop = refused(NOW - 5 * D + 60, "203.0.113.7:51820", "bad-source", {
        peer_id: "p1",
        peer: "Phone",
        from: "192.168.88.15",
      })
      const [p] = problems(log(...sessions, drop), state(phone), status({ p1: { ago: 5 * D } }))
      // dropped LAN traffic is not why it went quiet: a second fix on the quiet card
      expect(p).toMatchObject({ kind: "quiet", action: "edit", suggest: "192.168.88.0/24" })
      expect(p.fix).toMatch(/^Check that Phone is on/)
      expect(p.also).toMatch(/^Also: its traffic from 192\.168\.88\.15 was dropped/)
    })
  })

  it("puts unknown clients with the wrong keys on one card", () => {
    const l = log(
      refused(NOW - H, "192.0.2.3:1234", "unknown-key"),
      refused(NOW - 2 * H, "192.0.2.4:1234", "unknown-key"),
    )
    const ps = problems(l, state(phone), status())
    expect(ps).toHaveLength(1)
    expect(ps[0]).toMatchObject({ kind: "client", title: "2 addresses", search: "" })
    expect(ps[0].cause).toMatch(/192\.0\.2\.3 and 192\.0\.2\.4/)
  })

  it("leaves the device's own IPv6 noise out of a card's evidence", () => {
    const sessions = [connected(phone, NOW - 7 * D), connected(phone, NOW - 6 * D), connected(phone, NOW - 5 * D)]
    const drop = (from: string, at: number) =>
      refused(at, "203.0.113.7:51820", "bad-source", { peer_id: "p1", peer: "Phone", from })
    const l = log(...sessions, drop("192.168.88.15", NOW - 5 * D + 60), drop("fe80::1", NOW - 5 * D + 120))
    const [p] = problems(l, state(phone), status({ p1: { ago: 5 * D } }))
    expect(p.kind).toBe("quiet")
    expect(p.events[0].from).toBe("192.168.88.15")
    expect(p.events.some((e) => e.from === "fe80::1")).toBe(false)
  })

  it("tells cards about a peer that is down from the rest", () => {
    const quiet = log(connected(phone, NOW - 7 * D), connected(phone, NOW - 6 * D), connected(phone, NOW - 5 * D))
    const down = status({ p1: { ago: 5 * D } })
    const [p] = problems(quiet, state(phone), down)
    expect(peerDown(p, down)).toBe(true)
    // no live status: nothing counts as down
    expect(peerDown(p, undefined)).toBe(false)
    // a card about noise around a peer is not about the peer being down
    const roam = (at: number) =>
      ev({
        at,
        kind: "roamed",
        peer_id: "p1",
        peer: "Phone",
        network_id: "n1",
        endpoint: "198.51.100.1:1",
        from: "198.51.100.2:1",
      })
    const offline = status({ p1: { ago: 2 * H } })
    const [flap] = problems(
      log(roam(NOW - 600), roam(NOW - 1200), roam(NOW - 1800), roam(NOW - 2400)),
      state(phone),
      offline,
    )
    expect(flap.kind).toBe("flapping")
    expect(peerDown(flap, offline)).toBe(false)
  })

  it("says when each card clears", () => {
    const l = log(
      connected(phone, NOW - 3 * D),
      disconnected(phone, NOW - 2 * D),
      refused(NOW - H, "203.0.113.7:4000", "unknown-key"),
    )
    const [p] = problems(l, state(phone), status({ p1: { ago: 2 * D } }))
    expect(p.clears).toMatch(/Clears when Phone connects/)
  })

  it("keeps a burst of address changes for a day", () => {
    const roam = (at: number) =>
      ev({
        at,
        kind: "roamed",
        peer_id: "p1",
        peer: "Phone",
        network_id: "n1",
        endpoint: "198.51.100.1:1",
        from: "198.51.100.2:1",
      })
    const l = log(roam(NOW - 5 * H), roam(NOW - 5 * H - 600), roam(NOW - 5 * H - 1200), roam(NOW - 5 * H - 1800))
    expect(problems(l, state(phone), status({ p1: { ago: 30 } }))[0]?.kind).toBe("flapping")
    const spread = log(roam(NOW - H), roam(NOW - 3 * H), roam(NOW - 5 * H), roam(NOW - 7 * H))
    expect(problems(spread, state(phone), status({ p1: { ago: 30 } }))).toEqual([])
  })

  it("finds an address that keeps changing", () => {
    const roam = (at: number, endpoint: string, from: string) =>
      ev({ at, kind: "roamed", peer_id: "p1", peer: "Phone", network_id: "n1", endpoint, from })
    const l = log(
      roam(NOW - 50 * 60, "198.51.100.1:1", "198.51.100.2:1"),
      roam(NOW - 40 * 60, "198.51.100.2:1", "198.51.100.1:1"),
      roam(NOW - 30 * 60, "198.51.100.1:1", "198.51.100.2:1"),
      roam(NOW - 20 * 60, "198.51.100.2:1", "198.51.100.1:1"),
    )
    const [p] = problems(l, state(phone), status({ p1: { ago: 30 } }))
    expect(p).toMatchObject({ kind: "flapping", filter: "moved" })
  })

  it("lists the fixable problems first", () => {
    const router = peer("r1", "Router")
    const l = log(
      refused(NOW - 10, "192.0.2.3:1234", "unknown-key"),
      refused(NOW - H, "203.0.113.9:13231", "bad-source", { peer_id: "r1", peer: "Router", from: "192.168.1.4" }),
    )
    const ps = problems(l, state(phone, router), status())
    expect(ps.map((p) => p.kind)).toEqual(["source", "client"])
  })
})
