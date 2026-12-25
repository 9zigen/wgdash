import { toList } from "@/lib/format"

// IPv4 and IPv6 networks as numbers, to tell which one lies inside another.

interface Prefix {
  v6: boolean
  /** Network address as a number, and how many of its bits count. */
  net: bigint
  bits: number
}

/** Reads what the server takes as a network: an address, with or without a prefix length. */
export function parse(s: string): Prefix | undefined {
  const [addr, length, ...rest] = s.split("/")
  const v6 = addr.includes(":")
  const size = v6 ? 128 : 32
  if (rest.length || (length !== undefined && !/^(0|[1-9]\d{0,2})$/.test(length))) return
  const bits = length === undefined ? size : Number(length)
  if (bits > size) return
  let value: bigint
  if (v6) {
    if (!/^[\da-f:.]+$/i.test(addr) || !URL.canParse(`http://[${addr}]/`)) return
    // the browser writes any IPv6 address the short way, with at most one "::" to fill in
    const [head, tail] = new URL(`http://[${addr}]/`).hostname
      .slice(1, -1)
      .split("::")
      .map((half) => half.split(":").filter(Boolean))
    const groups = tail ? [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail] : head
    value = groups.reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n)
  } else {
    if (!/^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(?!$)|$)){4}$/.test(addr)) return
    value = addr.split(".").reduce((n, octet) => (n << 8n) | BigInt(octet), 0n)
  }
  const host = BigInt(size - bits)
  return { v6, net: (value >> host) << host, bits }
}

export const isPrefix = (s: string) => parse(s) !== undefined

/** Entries of a list that are not networks. While someone types, the last one is not finished yet. */
export function badPrefixes(text: string, typing: boolean): string[] {
  const list = toList(text)
  return (typing && /[^\s,]$/.test(text) ? list.slice(0, -1) : list).filter((x) => !isPrefix(x))
}

/** Whether network a lies inside b, or is the same. */
export function inside(a: Prefix, b: Prefix): boolean {
  const drop = BigInt((a.v6 ? 128 : 32) - b.bits)
  return a.v6 === b.v6 && a.bits >= b.bits && a.net >> drop === b.net >> drop
}

const privateRanges = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "fc00::/7",
  "fe80::/10",
]
export const isPrivate = (p: Prefix) => privateRanges.some((range) => inside(p, parse(range)!))

/** Whether one of these networks already covers this one. */
export function isInside(net: string, list: string[]): boolean {
  const n = parse(net)
  return (
    !!n &&
    list.some((x) => {
      const around = parse(x)
      return !!around && inside(n, around)
    })
  )
}

/** Whether this is an address on the internet, and not the default route to all of it. */
export function isPublic(net: string): boolean {
  const n = parse(net)
  return !!n && n.bits > 1 && !isPrivate(n)
}

/** Whether two networks share addresses: one of them is inside the other. */
export const overlap = (a: string, b: string) => isInside(a, [b]) || isInside(b, [a])
