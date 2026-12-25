import type { Trace } from "@/lib/peer-traffic"

const LINK = "Link them under Routing → Network links."

/** One sentence on what becomes of traffic to an address, and what to do if that is not wanted. */
export function verdict(
  t: Trace,
  {
    me,
    off,
    exit,
    custom,
    single,
  }: {
    me: string
    /** This peer is turned off. */
    off?: boolean
    /** Name of the exit peer. */
    exit?: string
    /** The networks are listed by hand. */
    custom?: boolean
    /** One address was tested, and not a network. */
    single?: boolean
  },
): string {
  const text = sentence(t, me, exit, !!custom, !!single)
  // its settings only matter for the tunnel, which is down
  return off && !["own", "self", "behind", "mixed"].includes(t.way)
    ? `${me} is turned off. Once it is on: ${text}`
    : text
}

function sentence(t: Trace, me: string, exit: string | undefined, custom: boolean, single: boolean): string {
  const net = t.network ? `“${t.network.name}”` : "that network"
  const who = t.peer ? (t.behind ? `the LAN behind ${t.peer.name}` : t.peer.name) : net
  const asleep = t.peer && !t.peer.enabled
  // linking alone would not get through to a peer that lists its networks by hand
  const andThere = t.refused ? ` Then add this network to the AllowedIPs of ${t.peer!.name}, too.` : ""
  switch (t.way) {
    case "self":
      return `That is ${me} itself.`
    case "behind":
      return `That is behind ${me}, so it doesn't use the tunnel.`
    case "vps":
      return "That is the VPS itself, at the end of the tunnel."
    case "mixed":
      return "That range is wider than the networks in it. Test one of them, or a single address."
    case "own":
      if (t.internet) return "Stays out of the tunnel and uses the device's own internet connection."
      if (t.inside === "vps") return "Stays out of the tunnel. It is the VPS: to reach it there, add it to AllowedIPs."
      if (t.inside === "unlinked")
        return custom
          ? `Stays out of the tunnel: ${net} is not linked to this network. Link them under Routing → Network links, and add it to AllowedIPs here.${andThere}`
          : `Stays out of the tunnel: ${net} is not linked to this network. ${LINK}${andThere}`
      if (t.inside === "no6") return `Stays out of the tunnel, where ${me} has no IPv6 address.`
      if (t.inside === "isolated")
        return `Stays out of the tunnel. ${net} isolates its peers, so ${me} couldn't reach it anyway.`
      if (custom && t.inside === "replies" && t.refused)
        return `Stays out of the tunnel. ${me} couldn't start a connection to it, and ${t.peer!.name} leaves this network out of its AllowedIPs.`
      if (custom && t.inside === "replies")
        return `Stays out of the tunnel. With its network in AllowedIPs, it could connect to ${me}, but not the other way.`
      if (custom && t.inside === "open" && t.refused)
        return `Stays out of the tunnel. To reach it, add its network to AllowedIPs here, and this network to those of ${t.peer!.name}.`
      if (custom && t.inside === "open") return "Stays out of the tunnel. To reach it, add its network to AllowedIPs."
      return "Stays out of the tunnel. The device looks for it on its own local network."
    case "open":
      if (t.internet) return `Goes through the VPS${exit ? ` and ${exit}` : ""} to the internet.`
      if (asleep) return `The way is open, but ${t.peer!.name} is turned off.`
      if (t.refused) return `Gets to ${t.peer!.name}, whose custom AllowedIPs leave this network out, so it drops it.`
      if (single && !t.peer && t.network) return `The way to ${net} is open, but no peer has this address yet.`
      if (t.peer || t.network) return `${me} can connect to ${who}.`
      return `Goes through the VPS to ${exit ?? "the exit peer"}, if that knows the way.`
    case "replies":
      if (asleep) return `${me} can't start a connection to ${who}, only reply to it. ${t.peer!.name} is turned off.`
      if (t.refused)
        return `${me} can't start a connection to ${who}, and ${t.peer!.name} leaves this network out of its AllowedIPs.`
      return `${me} can't start a connection to ${who}, but can reply when it connects.`
    case "isolated":
      return `Stops at the VPS: ${net} isolates its peers, so only the VPS answers.`
    case "unlinked":
      return `Stops at the VPS: ${net} is not linked to this network. ${LINK}${andThere}`
    case "unknown":
      return asleep
        ? `Goes as far as the VPS: ${who} is out of reach while ${t.peer!.name} is turned off.`
        : "Goes as far as the VPS: no other peer has this address."
    case "blocked":
      return "Stops at the VPS, which lets no internet traffic out for this peer."
    case "refused": // a group on the map; an address there is "open" or "replies"
    case "no6":
      return `Gets nowhere: it is IPv6, and ${me} has no IPv6 address in this network.`
  }
}
