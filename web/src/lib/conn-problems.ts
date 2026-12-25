/**
 * How the Activity tab reads the connection log: what each refusal most likely was (makeDiagnose)
 * and which open problems the log shows (findProblems). Pure functions of the log, the peers and
 * the live status, so they can be tested without a page.
 */
import type { AppState, ConnEvent, ConnLog, ConnRefusal, Network, Peer, Status } from "@/lib/api"
import { listText } from "@/lib/format"

/** "moved" is a peer's address changing while connected. */
export type Filter = "all" | "refused" | "harmless" | "moved"

export const DAY = 86400
export const HOUR = 3600
/** How recent the last handshake must be for a peer to count as online, as on the Peers tab. */
const ONLINE = 180

export const attempts = (e: ConnEvent) => e.count ?? 1
export const sum = (evs: ConnEvent[]) => evs.reduce((n, e) => n + attempts(e), 0)
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`
/** "203.0.113.7:51820" → "203.0.113.7", "[2001:db8::1]:4500" → "2001:db8::1". Endpoints only. */
export const hostOf = (endpoint?: string) => (endpoint ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "")

/** "45 min", "2 h 5 min", "3 d 4 h". */
export function span(sec: number) {
  const m = Math.round(sec / 60)
  if (m < 1) return "under a minute"
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
  return h % 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${Math.floor(h / 24)} d`
}

/** What each kernel refusal usually means, in the words someone fixing it needs. */
export const REFUSAL: Record<ConnRefusal, string> = {
  "unknown-key": "Its key is not a peer of this network: a removed peer, or a config made for another server",
  "bad-mac": "Made for a different server key, or not a WireGuard client at all (a scanner)",
  "bad-source": "A peer sent traffic from an address it is not allowed to use",
  "bad-response": "A handshake reply that matches nothing this server sent",
}

/**
 * A packet from a link-local or multicast IPv6 address is the device's own housekeeping (router and
 * neighbour discovery) sent over the tunnel. WireGuard drops it as coming from an address the peer
 * may not use, but no allowed address could or should let it through, so it is not a problem.
 */
const LOCAL_SOURCE = /^(fe[89ab][0-9a-f]|ff[0-9a-f]{2}):/i
export const isHarmless = (e: ConnEvent) =>
  e.kind === "rejected" && e.reason === "bad-source" && LOCAL_SOURCE.test(e.from ?? "")

/** The second line of a log row. Routine events need none, which keeps them to one line. */
export function detail(e: ConnEvent): string {
  switch (e.kind) {
    case "roamed":
      return e.from ? `Was ${e.from}` : ""
    case "rejected":
      if (isHarmless(e)) return `Sent from ${e.from}: IPv6 housekeeping the device sends by itself.`
      if (e.reason === "bad-source" && e.from) return `Sent from ${e.from}, which is not its address`
      return e.reason ? REFUSAL[e.reason] : "Refused by WireGuard"
    default:
      return ""
  }
}

/** "Dec 15" */
export const dateText = (ts: number) =>
  new Date(ts * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })

/** Whether a peer has a handshake recent enough to count as online right now. */
export const isOnline = (p: Peer, status?: Status) => {
  const hs = status?.peers[p.public_key]?.handshake ?? 0
  return !!status && hs > 0 && status.now - hs < ONLINE
}

// ----------------------------------------------------------------------------- addresses

const ipv4 = (ip: string) => {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip)
  if (!m) return undefined
  const b = m.slice(1).map(Number)
  return b.some((x) => x > 255) ? undefined : ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0
}

/** Whether an IPv4 address is inside an IPv4 prefix ("10.8.0.0/24"). */
export function inPrefix(ip: string, prefix: string) {
  const [net, bits] = prefix.split("/")
  const a = ipv4(ip)
  const n = ipv4(net)
  const len = Number(bits)
  if (a === undefined || n === undefined || !Number.isInteger(len) || len < 0 || len > 32) return false
  const mask = len === 0 ? 0 : (~0 << (32 - len)) >>> 0
  return (a & mask) >>> 0 === (n & mask) >>> 0
}

/** Ranges a LAN behind a router uses: private (RFC 1918) and carrier-grade NAT space. */
const LAN_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"]

/**
 * What a source address outside a peer's allowed ones says about the fix:
 * - "lan": a private address, so most likely a LAN behind the peer; suggest is its usual /24;
 * - "tunnel": an address of this VPN itself, so the peer forwards another peer's traffic;
 * - "public": a public address, so the device sends traffic from elsewhere into the tunnel
 *   without NAT. Routing a public /24 to the peer is not the fix.
 */
export type SourceKind = { kind: "lan"; suggest: string } | { kind: "tunnel" | "public" | "other" }

export function sourceKind(from: string, network?: Network): SourceKind {
  if (ipv4(from) === undefined) return { kind: "other" }
  if (network?.cidr && inPrefix(from, network.cidr)) return { kind: "tunnel" }
  if (!LAN_RANGES.some((r) => inPrefix(from, r))) return { kind: "public" }
  const [a, b, c] = from.split(".")
  return { kind: "lan", suggest: `${a}.${b}.${c}.0/24` }
}

// ----------------------------------------------------------------------------- refusals

/**
 * What a refusal from an unknown client most likely was, with the evidence in words. WireGuard says
 * only why it dropped the packet, so the rest is inferred:
 * - "near": the address is one a peer connects from, so probably that device, or another one
 *   behind the same router, with an old config;
 * - "gone": the address a deleted peer connected from;
 * - "client": a real WireGuard client set up wrongly. An unknown key passed the server-key check,
 *   which only a config for this server can; a wrong server key that comes back later, or retries
 *   for a while, behaves like a client too;
 * - "scan": one short burst from an address no peer uses, the usual internet background noise.
 */
export type Verdict =
  | {
      kind: "near"
      peer: Peer
      text: string
      /** the address is the one the peer uses now, not one it moved away from */
      latest: boolean
      /** carrier-grade NAT space, which many unrelated devices share */
      shared: boolean
      /** when the peer last used the address */
      usedAt: number
    }
  | { kind: "gone"; name: string; text: string }
  | { kind: "client" | "scan"; text: string }

/** Retrying for this long, at least three times, is how a WireGuard client behaves, not a probe. */
const CLIENT_BURST = 15
/** Coming back after this long is a device that keeps trying, not a single probe. */
const CLIENT_RETURN = 1800

export function makeDiagnose(log: ConnLog, state: AppState, status?: Status) {
  const byId = new Map(state.peers.map((p) => [p.id, p]))
  /** a live peer, or the name of a deleted one, by an address it connected from */
  const peerAt = new Map<string, Peer | string>()
  // oldest first, so the latest peer seen at an address wins
  for (const e of [...log.events].reverse()) {
    if (e.kind === "rejected" || !e.peer_id) continue
    const p = byId.get(e.peer_id) ?? e.peer
    if (p) for (const ep of [e.endpoint, e.from]) if (ep) peerAt.set(hostOf(ep), p)
  }
  /** each peer's current address, and when a peer last used an address */
  const latestHost = new Map<string, string>()
  const usedAt = new Map<string, number>()
  for (const e of log.events) {
    if (e.kind === "rejected" || !e.peer_id || !e.endpoint) continue
    if (!latestHost.has(e.peer_id)) latestHost.set(e.peer_id, hostOf(e.endpoint))
    const h = hostOf(e.endpoint)
    usedAt.set(h, Math.max(usedAt.get(h) ?? 0, e.at))
  }
  for (const p of state.peers) {
    const ep = status?.peers[p.public_key]?.endpoint
    if (ep) {
      peerAt.set(hostOf(ep), p)
      latestHost.set(p.id, hostOf(ep))
    }
  }
  const tries = new Map<string, ConnEvent[]>()
  for (const e of log.events) {
    if (e.kind !== "rejected" || e.peer_id || !e.endpoint) continue
    const h = hostOf(e.endpoint)
    if (!tries.has(h)) tries.set(h, [])
    tries.get(h)!.push(e)
  }

  return (e: ConnEvent): Verdict | undefined => {
    if (e.kind !== "rejected" || e.peer_id || !e.endpoint) return undefined
    if (e.reason !== "unknown-key" && e.reason !== "bad-mac") return undefined
    const wrongKey =
      e.reason === "unknown-key" ? "with a key that is no longer a peer here" : "set up with a different server key"
    const host = hostOf(e.endpoint)
    const peer = peerAt.get(host)
    if (typeof peer === "string")
      return {
        kind: "gone",
        name: peer,
        text: `Probably ${peer}, which was removed from this server, or another device behind the same router: it still has a tunnel ${wrongKey}. Delete that tunnel on the device, or re-import a current config.`,
      }
    if (peer) {
      const latest = latestHost.get(peer.id) === host
      const shared = inPrefix(host, "100.64.0.0/10")
      const when = usedAt.get(host) ?? 0
      return {
        kind: "near",
        peer,
        latest,
        shared,
        usedAt: when,
        text:
          latest && !shared
            ? `Probably ${peer.name}, or another device behind the same router, ${wrongKey}. Re-import its config.`
            : `Possibly ${peer.name}, which used this address${when ? ` on ${dateText(when)}` : ""}, or another device there, ${wrongKey}.`,
      }
    }
    if (e.reason === "unknown-key")
      return {
        kind: "client",
        text: "A WireGuard client set up for this server (it has the server's key), but its own key is not a peer: a removed peer, or a config from before its keys changed.",
      }
    const rows = tries.get(host) ?? [e]
    const over = Math.max(...rows.map((r) => r.at)) - Math.min(...rows.map((r) => r.first ?? r.at))
    const burst = e.at - (e.first ?? e.at)
    const like = `, like a WireGuard client: probably a device ${wrongKey}, such as a config for another server.`
    if (rows.length > 1 && over >= CLIENT_RETURN)
      return { kind: "client", text: `Tried at ${rows.length} separate times over ${span(over)}${like}` }
    if (attempts(e) >= 3 && burst >= CLIENT_BURST) return { kind: "client", text: `Retried for ${span(burst)}${like}` }
    // logged before 0.1.16, repeats have no start time: too little to go on
    if (e.first === undefined && attempts(e) > 1) return undefined
    return {
      kind: "scan",
      text: `${attempts(e) === 1 ? "A single attempt" : "One short burst"} from an address no peer uses: probably an internet scanner. Nothing to do.`,
    }
  }
}
export type Diagnose = ReturnType<typeof makeDiagnose>

/** Refusals that need nothing doing: scans, and a peer's own link-local IPv6 packets. */
export const ignorable = (e: ConnEvent, diagnose: Diagnose) => isHarmless(e) || diagnose(e)?.kind === "scan"

// ----------------------------------------------------------------------------- open problems

export type ProblemKind = "old-config" | "maybe-old-config" | "deleted" | "client" | "source" | "quiet" | "flapping"
/** "act": the admin can fix it; "watch": worth knowing, may need a look at the device */
export type Tone = "act" | "watch"

export const TONE: Record<ProblemKind, Tone> = {
  "old-config": "act",
  "maybe-old-config": "watch",
  deleted: "act",
  source: "act",
  quiet: "watch",
  client: "watch",
  flapping: "watch",
}

/** One thing that needs a look, per source: a peer, a deleted peer, or an address no peer uses. */
export type Problem = {
  key: string
  kind: ProblemKind
  title: string
  /** what to do, first: the line someone scanning the cards reads */
  fix: string
  /** why the page thinks so */
  cause: string
  /** the counts and times it rests on */
  evidence: string
  /** when the card goes away by itself */
  clears: string
  /** the log rows behind it, newest first, shown on the card */
  events: ConnEvent[]
  last: number
  /** the log view that holds the evidence */
  filter: Filter
  search: string
  peer?: Peer
  /** the fix this page can do itself */
  action?: "config" | "edit"
  /** for "edit": the address its traffic came from, which its networks should cover */
  from?: string
  /** for "edit": the network to offer adding */
  suggest?: string
  /** a second, smaller thing to fix, which the action is for: not why the card exists */
  also?: string
  /** the fix in a peer summary, whose state line already says how long the peer has been down */
  short?: string
}

/**
 * Needs action: a kind the admin fixes. A watch kind stays a watch even with a button: a card that
 * says "possibly" is not urgent, and a quiet peer's side fix is not why it is quiet.
 */
export const actionable = (p: Problem) => TONE[p.kind] === "act"

/** Kinds that are about a peer failing to connect, as opposed to noise around a working one. */
const DOWN_KINDS: ReadonlySet<ProblemKind> = new Set(["old-config", "maybe-old-config", "source", "quiet"])

/**
 * The card is about one of your peers that is not connected right now: what the admin asks about
 * first, whatever the card's tone. Needs the live status, without which nothing counts as down.
 */
export const peerDown = (p: Problem, status?: Status) =>
  !!p.peer && DOWN_KINDS.has(p.kind) && !!status && !isOnline(p.peer, status)

/** A peer with at least this many sessions, silent this many times its usual gap (and over a day), has gone quiet. */
const QUIET_MIN_SESSIONS = 3
const QUIET_FACTOR = 3
/** This many address changes within an hour is one device fighting another for the peer. */
const FLAP_CHANGES = 4

/** A refusal that proves the tunnel was up: data from the peer, dropped for its source address. */
export const provesSession = (e: ConnEvent) => e.kind === "rejected" && e.reason === "bad-source" && !!e.peer_id

/**
 * The fix for a peer whose traffic came from an address outside its allowed ones. Only a private
 * address is a LAN to add; a public one, or one of the VPN's own, means routing on the device.
 * A public one the peer itself connects from is its own internet traffic, not something to NAT.
 */
function sourceFix(
  name: string,
  from: string,
  network: Network | undefined,
  endpoint?: string,
): Pick<Problem, "fix" | "action" | "suggest"> & { why: string } {
  const s = sourceKind(from, network)
  switch (s.kind) {
    case "public":
      if (from === hostOf(endpoint))
        return {
          fix: `If this keeps happening, check routing on ${name}: its own internet traffic enters the tunnel`,
          why: `${from} is the internet address ${name} connects from. Connections that were open through its own internet when its routes changed keep that address; a short burst after changing its config stops by itself.`,
        }
      return {
        fix: `Turn on NAT (masquerade) for the tunnel on ${name}`,
        why: `${from} is a public address, not a network behind ${name}: the device forwards traffic from elsewhere into the tunnel without NAT.`,
      }
    case "tunnel":
      return {
        fix: `Check routing on ${name}: it forwards traffic from another address of this VPN`,
        why: `${from} is an address of this VPN, not a network behind ${name}.`,
      }
    default:
      return {
        fix: `If ${from} is on a network behind ${name}, add that network to the peer`,
        action: "edit",
        suggest: s.kind === "lan" ? s.suggest : undefined,
        why: "",
      }
  }
}

/**
 * The open problems, the fixable ones first. Everything clears by itself: a refusal after a day
 * without new attempts (or, for an old config, once the peer connects again), a quiet peer when it
 * connects, a flapping one after a day without a burst of changes. The cards and the peer summary
 * both read this.
 */
export function findProblems(
  log: ConnLog,
  state: AppState,
  status: Status | undefined,
  diagnose: Diagnose,
  now = Math.floor(Date.now() / 1000),
): Problem[] {
  const byId = new Map(state.peers.map((p) => [p.id, p]))
  const netOf = (p: Peer) => state.networks.find((n) => n.id === p.network_id)
  /** "2 d 4 h ago": one style for how long ago, like the spans on the same cards */
  const since = (t: number) => `${span(now - t)} ago`
  /** when a peer last worked: its handshake, or the log's last sign of a live tunnel */
  const lastWorked = (p: Peer) =>
    Math.max(
      status?.peers[p.public_key]?.handshake ?? 0,
      ...log.events.filter((e) => e.peer_id === p.id && (e.kind !== "rejected" || provesSession(e))).map((e) => e.at),
    )
  const connectedAfter = (peerId: string, t: number) =>
    log.events.some((e) => e.peer_id === peerId && e.kind === "connected" && e.at > t)
  const out: Problem[] = []

  // refusals worth a look in the last day, one problem per source; events are newest first
  type Source = Omit<Problem, "evidence" | "last" | "filter" | "events" | "clears">
  const groups = new Map<string, { source: Source; evs: ConnEvent[] }>()
  for (const e of log.events) {
    if (e.kind !== "rejected" || e.at < now - DAY || ignorable(e, diagnose)) continue
    const v = diagnose(e)
    const host = hostOf(e.endpoint)
    let source: Source
    // the server names a peer only for traffic it dropped for its source address
    if (e.peer_id && e.reason === "bad-source" && e.from) {
      const peer = byId.get(e.peer_id)
      const title = peer?.name ?? e.peer ?? host
      const s = sourceFix(title, e.from, peer && netOf(peer), e.endpoint)
      source = {
        key: `source:${e.peer_id}`,
        kind: "source",
        title,
        peer,
        search: title,
        from: e.from,
        fix: s.fix,
        action: s.action,
        suggest: s.suggest,
        cause: `Its tunnel works, but it sent traffic from ${e.from}, which is not one of its allowed addresses, so WireGuard dropped it.${s.why ? ` ${s.why}` : ""}`,
      }
    } else if (v?.kind === "near" && isOnline(v.peer, status)) {
      // the peer itself is connected right now, so the refusals are someone else at its address
      const peer = v.peer
      source = {
        key: `near:${peer.id}`,
        kind: "client",
        title: host,
        search: host,
        fix: `If another device behind the same router as ${peer.name} uses WireGuard, re-import its config`,
        cause: `${peer.name} is connected, but handshakes from its address (${host}) are refused: another device there, or a second copy of its config with old keys, is trying too.`,
      }
    } else if (v?.kind === "near" && (!v.latest || v.shared)) {
      // an address the peer has moved away from, or one many devices share: worth knowing, not proof
      const peer = v.peer
      source = {
        key: `near:${peer.id}`,
        kind: "maybe-old-config",
        title: peer.name,
        peer,
        // by name, so the log also shows the peer's own events and its summary
        search: peer.name,
        // the fix keeps its "if": the refusals may not be this peer's. When it is down, say for how
        // long and offer the config, but it stays a watch
        ...(status && !isOnline(peer, status)
          ? {
              fix: `${peer.name} has not connected for ${span(now - lastWorked(peer))}; if it cannot, re-import its config`,
              short: "If it cannot connect, re-import its config",
              action: "config" as const,
            }
          : { fix: `If ${peer.name} cannot connect, re-import its config there` }),
        cause: `Handshakes from ${host}, an address ${peer.name} used${v.usedAt ? ` on ${dateText(v.usedAt)}` : ""}, are refused. ${
          v.shared
            ? "Many mobile users share that address (carrier NAT), so they may come from someone else."
            : `${peer.name} has used another address since, so they may come from another device.`
        }`,
      }
    } else if (v?.kind === "near") {
      const peer = v.peer
      source = {
        key: `near:${peer.id}`,
        kind: "old-config",
        title: peer.name,
        peer,
        search: peer.name,
        action: "config",
        fix: `Re-import the config on ${peer.name}`,
        cause:
          e.reason === "unknown-key"
            ? "Handshakes from the address it uses are refused: they carry a key that is no longer a peer here. It is this device, or another one behind the same router."
            : "Handshakes from the address it uses are refused: they are made for a different server key. It is this device, or another one behind the same router.",
      }
    } else if (v?.kind === "gone") {
      source = {
        key: `gone:${v.name}`,
        kind: "deleted",
        title: v.name,
        search: host,
        fix: `Delete the old tunnel on the device that was ${v.name}`,
        cause: `${v.name} was removed from this server, but a device at its address (or behind the same router) still has its tunnel and keeps trying.`,
      }
    } else if (e.reason === "bad-source" || e.reason === "bad-response") {
      // a peer's traffic the server could not put a name to: not a client with the wrong keys
      source = {
        key: `host:${host}`,
        kind: "client",
        title: host,
        search: host,
        fix:
          e.reason === "bad-source"
            ? `Find the peer that connects from ${host} and check which addresses it sends from`
            : "Nothing to do unless it keeps happening",
        cause: detail(e),
      }
    } else {
      // every unknown client with the wrong keys shares one card: the advice is the same for each
      source = {
        key: "unknown-clients",
        kind: "client",
        title: host,
        search: host,
        fix: "If you know this device, re-import its config; if not, there is nothing to do",
        cause: v?.text ?? detail(e),
      }
    }
    const g = groups.get(source.key)
    if (g) g.evs.push(e)
    else groups.set(source.key, { source, evs: [e] })
  }
  for (const { source, evs } of groups.values()) {
    const last = evs[0].at
    // an old config is fixed once the peer makes a fresh connection after the last refusal
    const keys = source.kind === "old-config" || source.kind === "maybe-old-config"
    if (keys && source.peer && connectedAfter(source.peer.id, last)) continue
    const first = Math.min(...evs.map((e) => e.first ?? e.at))
    const hosts = [...new Set(evs.map((e) => hostOf(e.endpoint)))]
    const merged =
      hosts.length > 1
        ? {
            title: plural(hosts.length, "address", "addresses"),
            search: "",
            fix: "If you know these devices, re-import their configs; if not, there is nothing to do",
            cause: `Refused handshakes from ${listText(hosts)} look like WireGuard clients with the wrong keys rather than scanners: they came back or kept retrying.`,
          }
        : {}
    out.push({
      ...source,
      ...merged,
      filter: "refused",
      last,
      events: evs,
      evidence: `${plural(sum(evs), "attempt")}${last - first >= 60 ? ` over ${span(last - first)}` : ""}, latest ${since(last)}`,
      clears:
        keys && source.peer
          ? `Clears when ${source.peer.name} connects, or after a day without new attempts.`
          : "Clears after a day without new attempts.",
    })
  }

  for (const p of state.peers) {
    if (!p.enabled) continue
    const mine = log.events.filter((e) => e.peer_id === p.id && (e.kind !== "rejected" || provesSession(e)))
    const handshake = status?.peers[p.public_key]?.handshake ?? 0

    // gone quiet: silent far longer than its usual rhythm. Without the live status a peer in a long
    // session looks silent too (its last event is the connect), so wait for it.
    const starts = mine
      .filter((e) => e.kind === "connected")
      .map((e) => e.at)
      .sort((x, y) => x - y)
    // a peer that already has a problem card is not quiet: that card says what it is doing
    const covered = out.some((x) => x.peer?.id === p.id)
    if (status && !isOnline(p, status) && !covered && starts.length >= QUIET_MIN_SESSIONS) {
      const gaps = starts
        .slice(1)
        .map((t, i) => t - starts[i])
        .sort((x, y) => x - y)
      const usual = gaps[Math.floor(gaps.length / 2)]
      const lastOk = Math.max(handshake, ...mine.map((e) => e.at))
      const silent = now - lastOk
      // its last real sign of life may say why it stopped (link-local noise proves the tunnel was
      // up, but says nothing about what is wrong)
      const lastSign = mine.find((e) => !isHarmless(e))
      // handshakes refused since then: it is reaching the server with the wrong keys
      const refusedSince = log.events.find((e) => {
        if (e.kind !== "rejected" || e.at <= lastOk) return false
        const v = diagnose(e)
        return v?.kind === "near" && v.peer.id === p.id && v.latest && !v.shared
      })
      if (silent > Math.max(DAY, QUIET_FACTOR * usual)) {
        const base = {
          key: `quiet:${p.id}`,
          kind: "quiet" as const,
          title: p.name,
          peer: p,
          filter: "all" as const,
          search: p.name,
          last: lastOk,
          // the cause gives the silence; this is what the rhythm rests on
          evidence: `${plural(starts.length, "session")} in the log, the last one started ${since(starts[starts.length - 1])}`,
          clears: `Clears when ${p.name} connects.`,
        }
        // when the log says why it stopped, the card is named after that cause
        if (refusedSince)
          out.push({
            ...base,
            kind: "old-config",
            action: "config",
            events: [refusedSince, ...mine.filter((e) => !isHarmless(e)).slice(0, 2)],
            fix: `Re-import the config on ${p.name}`,
            cause: `It still reaches the server, but its handshakes are refused, the latest ${since(refusedSince.at)}: its config has old keys.`,
          })
        else if (lastSign && provesSession(lastSign) && lastSign.from) {
          // dropped LAN traffic does not stop handshakes, so it is not why the peer is quiet: the card
          // stays "gone quiet", and the address is a second thing to fix
          const s = sourceFix(p.name, lastSign.from, netOf(p), lastSign.endpoint)
          out.push({
            ...base,
            action: s.action,
            from: lastSign.from,
            suggest: s.suggest,
            events: mine.filter((e) => !isHarmless(e)).slice(0, 3),
            fix: `Check that ${p.name} is on, online and has its tunnel switched on`,
            cause: `It usually connects every ${span(usual)}, but nothing has come from it for ${span(silent)}.`,
            also: `Also: its traffic from ${lastSign.from} was dropped, ${since(lastSign.at)}, as not one of its allowed addresses. ${s.fix}.${s.why ? ` ${s.why}` : ""}`,
          })
        } else
          out.push({
            ...base,
            events: mine.filter((e) => !isHarmless(e)).slice(0, 3),
            fix: `Check that ${p.name} is on, online and has its tunnel switched on`,
            cause: `It usually connects every ${span(usual)}, but nothing has come from it for ${span(silent)}.`,
          })
      }
    }

    // address keeps changing: two devices with one config, or a router with two internet links.
    // FLAP_CHANGES changes within an hour, at any point in the last day, keep the card up
    const moves = mine.filter((e) => e.kind === "roamed" && e.at >= now - DAY)
    const flapped = moves.some(
      (e, i) => i + FLAP_CHANGES - 1 < moves.length && e.at - moves[i + FLAP_CHANGES - 1].at <= HOUR,
    )
    if (flapped) {
      const hosts = [
        ...new Set(
          moves
            .flatMap((e) => [e.endpoint, e.from])
            .filter((x): x is string => !!x)
            .map(hostOf),
        ),
      ]
      out.push({
        key: `flap:${p.id}`,
        kind: "flapping",
        title: p.name,
        peer: p,
        filter: "moved",
        search: p.name,
        last: moves[0].at,
        events: moves,
        fix: `Give each device that uses ${p.name}'s config its own peer`,
        cause: `Its address keeps switching between ${listText(hosts.slice(0, 3))}: usually one config on two devices, which take the tunnel from each other, or a router with two internet links.`,
        evidence: `${plural(moves.length, "change")} over ${span(moves[0].at - moves[moves.length - 1].at)}, the latest ${since(moves[0].at)}`,
        clears: "Clears after a day without a burst of changes.",
      })
    }
  }

  return out.sort((x, y) => Number(actionable(y)) - Number(actionable(x)) || y.last - x.last)
}
