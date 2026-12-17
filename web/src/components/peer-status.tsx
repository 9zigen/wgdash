import { type Peer, type Status } from "@/lib/api"
import { ago } from "@/lib/format"
import { cn } from "@/lib/utils"

export type PeerTone = "on" | "idle" | "new" | "off"

/**
 * When the peer last worked: its latest handshake, or, once the kernel has forgotten that (an
 * interface restart or a reboot clears it), the last time the connection log saw it.
 */
export function lastSeen(p: Peer, status?: Status) {
  const hs = status?.peers[p.public_key]?.handshake ?? 0
  const logged = status?.seen?.[p.id] ?? 0
  return { at: Math.max(hs, logged), fromLog: !hs && logged > 0 }
}

export function peerState(p: Peer, status?: Status) {
  const { at } = lastSeen(p, status)
  if (!p.enabled) return { tone: "off", label: "Disabled" } as const
  if (!at) return { tone: "new", label: "Never connected" } as const
  return status!.now - at < 180
    ? ({ tone: "on", label: "Online" } as const)
    : ({ tone: "idle", label: "Idle" } as const)
}

/** Label colour for each state: online and idle take their status hue, the rest stay quiet. */
export const toneText: Record<PeerTone, string> = {
  on: "text-success-text",
  idle: "text-warning-text",
  new: "text-muted-foreground",
  off: "text-muted-foreground",
}

/** "handshake 4s ago" while online, "last seen 3d ago" once it went quiet. */
export function seenText(p: Peer, status?: Status) {
  const { at, fromLog } = lastSeen(p, status)
  if (!at || !status) return ""
  const online = p.enabled && status.now - at < 180
  if (fromLog) return `last seen ${ago(at, status.now)} (connection log)`
  return `${online ? "handshake" : "last seen"} ${ago(at, status.now)}`
}

/**
 * Online pulses green, idle is amber, a peer that never connected is an empty ring, and a
 * disabled one is a struck-through ring, so the four states differ in shape, not only colour.
 */
export function StatusDot({ tone }: { tone: PeerTone }) {
  return (
    <span className="relative flex size-2.5 shrink-0 items-center justify-center" aria-hidden>
      {tone === "on" && (
        <span className="absolute inline-flex size-2 animate-ping rounded-full bg-success opacity-60" />
      )}
      <span
        className={cn(
          "relative inline-flex size-2 rounded-full",
          tone === "on" && "bg-success",
          tone === "idle" && "bg-warning",
          (tone === "new" || tone === "off") && "border-[1.5px] border-muted-foreground",
        )}
      />
      {tone === "off" && <span className="absolute h-[1.5px] w-2.5 -rotate-45 rounded-full bg-muted-foreground" />}
    </span>
  )
}
