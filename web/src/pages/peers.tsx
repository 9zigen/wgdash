import * as React from "react"
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  EllipsisIcon,
  FileTextIcon,
  KeyRoundIcon,
  NetworkIcon,
  PencilIcon,
  PlusIcon,
  PowerIcon,
  QrCodeIcon,
  SearchIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { useConfirm } from "@/components/confirm"
import { RoutingBadges } from "@/components/peer-badges"
import { lastSeen, type PeerTone, peerState, seenText, StatusDot, toneText } from "@/components/peer-status"
import { usePeerDialogs } from "@/components/peer-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Card, CardContent, CardDescription, CardHeader, CardTitle, type CardTone } from "@/components/ui/card"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { api, type AppState, type MutationResult, type Peer, type Status, useApiMutation } from "@/lib/api"
import { ago, fmtBytes } from "@/lib/format"
import { PEER_TEMPLATES } from "@/lib/templates"
import { cn } from "@/lib/utils"

type Rates = Record<string, { rx: number; tx: number }>

function useRates(status?: Status): Rates {
  const prev = React.useRef<Status | undefined>(undefined)
  const [rates, setRates] = React.useState<Rates>({})
  React.useEffect(() => {
    if (!status) return
    const p = prev.current
    if (p && status.now > p.now) {
      const dt = status.now - p.now
      const r: Rates = {}
      for (const [k, v] of Object.entries(status.peers)) {
        const o = p.peers[k]
        if (o) r[k] = { rx: Math.max(0, (v.rx - o.rx) / dt), tx: Math.max(0, (v.tx - o.tx) / dt) }
      }
      setRates(r)
    }
    prev.current = status
  }, [status])
  return rates
}

function Stat({
  icon: Icon,
  label,
  value,
  sub,
  tone,
}: {
  tone: CardTone
  icon: React.ElementType
  label: string
  value: React.ReactNode
  sub?: React.ReactNode
}) {
  return (
    <Card tone={tone} className="gap-1 py-3 sm:gap-2 sm:py-4">
      <CardHeader className="px-3 sm:px-4">
        <CardDescription className="flex items-center gap-2">
          <Icon className="size-4" />
          {label}
        </CardDescription>
      </CardHeader>
      <CardContent className="px-3 sm:px-4">
        <div className="text-xl font-semibold tabular-nums sm:text-2xl">{value}</div>
        {sub && <div className="mt-0.5 text-xs text-muted-foreground">{sub}</div>}
      </CardContent>
    </Card>
  )
}

const FLEET_ORDER: Record<PeerTone, number> = { on: 0, idle: 1, new: 2, off: 3 }
const FLEET_MAX = 28

/** Every peer as its status marker, online first: the whole fleet at a glance. */
function Fleet({ peers, status }: { peers: Peer[]; status?: Status }) {
  if (!peers.length) return null
  const tones = peers.map((p) => peerState(p, status).tone).sort((a, b) => FLEET_ORDER[a] - FLEET_ORDER[b])
  return (
    <span className="mt-1.5 flex flex-wrap items-center gap-1" aria-hidden>
      {tones.slice(0, FLEET_MAX).map((t, i) => (
        <StatusDot key={i} tone={t} />
      ))}
      {tones.length > FLEET_MAX && <span className="text-[10px] leading-none">+{tones.length - FLEET_MAX}</span>}
    </span>
  )
}

type SortKey = "name" | "network" | "address" | "status" | "transfer"
// text and addresses start A→Z / low→high; traffic starts with the busiest
const DESC_FIRST: SortKey[] = ["transfer"]

/** Tunnel addresses compare as numbers (10.8.0.9 before 10.8.0.10); anything else as text. */
function addrKey(a: string) {
  const m = a.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)/)
  return m
    ? m
        .slice(1)
        .map((x) => x.padStart(3, "0"))
        .join(".")
    : a
}
const STATUS_ORDER: Record<PeerTone, number> = { on: 0, idle: 1, new: 2, off: 3 }

/** A sortable column header: click to sort, click again to reverse, a third time to clear. */
function SortHead({
  label,
  k,
  sort,
  onSort,
  className,
}: {
  label: string
  k: SortKey
  sort: { key: SortKey; desc: boolean } | null
  onSort: (k: SortKey) => void
  className?: string
}) {
  const active = sort?.key === k
  const Icon = !active ? ArrowUpDownIcon : sort.desc ? ArrowDownIcon : ArrowUpIcon
  return (
    <TableHead className={className} aria-sort={!active ? "none" : sort.desc ? "descending" : "ascending"}>
      <button
        type="button"
        onClick={() => onSort(k)}
        className={cn(
          "inline-flex cursor-pointer items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          active && "text-foreground",
        )}
      >
        {label}
        <Icon className={cn("size-3.5", !active && "opacity-50")} aria-hidden />
      </button>
    </TableHead>
  )
}

export function PeersPage({ state, status }: { state: AppState; status?: Status }) {
  const [filter, setFilter] = React.useState("all")
  const [q, setQ] = React.useState("")
  const dialogs = usePeerDialogs()
  const networkId = filter !== "all" ? filter : undefined
  const rates = useRates(status)
  const confirm = useConfirm()
  const qc = useQueryClient()
  const searchRef = React.useRef<HTMLInputElement>(null)
  const [sort, setSort] = React.useState<{ key: SortKey; desc: boolean } | null>(null)
  const [selected, setSelected] = React.useState<Set<string>>(new Set())
  const [bulkBusy, setBulkBusy] = React.useState(false)
  const onSort = (k: SortKey) =>
    setSort((s) =>
      s?.key !== k
        ? { key: k, desc: DESC_FIRST.includes(k) }
        : s.desc === DESC_FIRST.includes(k)
          ? { key: k, desc: !s.desc }
          : null,
    )

  // N adds a peer, / jumps to search – only when nothing else wants the key.
  React.useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target instanceof Element ? e.target : null
      if (t?.closest("input, textarea, select, [contenteditable=true], [role=dialog], [role=alertdialog], [role=menu]"))
        return
      if (document.querySelector("[role=dialog], [role=alertdialog]")) return
      if (e.key === "/") {
        e.preventDefault()
        searchRef.current?.focus()
      } else if (e.key === "n" || e.key === "N") {
        e.preventDefault()
        dialogs.open({ networkId })
      }
    }
    window.addEventListener("keydown", on)
    return () => window.removeEventListener("keydown", on)
  }, [dialogs, networkId])

  const netById = (id: string) => state.networks.find((n) => n.id === id)
  const filtered = state.peers.filter(
    (p) =>
      (filter === "all" || p.network_id === filter) &&
      (!q || `${p.name} ${p.address} ${p.notes}`.toLowerCase().includes(q.toLowerCase())),
  )
  const traffic = (p: Peer) => {
    const v = status?.peers[p.public_key]
    return v ? v.rx + v.tx : -1
  }
  const rows = !sort
    ? filtered
    : [...filtered].sort((a, b) => {
        const d =
          sort.key === "status"
            ? STATUS_ORDER[peerState(a, status).tone] - STATUS_ORDER[peerState(b, status).tone]
            : sort.key === "transfer"
              ? traffic(a) - traffic(b)
              : sort.key === "name"
                ? a.name.localeCompare(b.name, undefined, { numeric: true })
                : sort.key === "network"
                  ? (netById(a.network_id)?.name ?? "").localeCompare(netById(b.network_id)?.name ?? "") ||
                    addrKey(a.address).localeCompare(addrKey(b.address))
                  : addrKey(a.address).localeCompare(addrKey(b.address))
        return sort.desc ? -d : d
      })
  // selection only counts peers that are still shown
  const picked = rows.filter((p) => selected.has(p.id))
  const allPicked = rows.length > 0 && picked.length === rows.length
  const pick = (id: string, on: boolean) =>
    setSelected((s) => {
      const n = new Set(s)
      if (on) n.add(id)
      else n.delete(id)
      return n
    })

  const online = state.peers.filter((p) => peerState(p, status).tone === "on").length
  let rx = 0,
    tx = 0,
    rrx = 0,
    rtx = 0
  for (const v of Object.values(status?.peers ?? {})) {
    rx += v.rx
    tx += v.tx
  }
  for (const v of Object.values(rates)) {
    rrx += v.rx
    rtx += v.tx
  }

  const toggle = useApiMutation((v: { id: string; enabled: boolean }) =>
    api("PATCH", `/api/peers/${v.id}`, { enabled: v.enabled }),
  )
  const rotate = useApiMutation((id: string) => api("POST", `/api/peers/${id}/rotate`), { success: "Keys rotated" })
  const del = useApiMutation((id: string) => api("DELETE", `/api/peers/${id}`), { success: "Peer deleted" })
  const onErr = { onError: (e: Error) => toast.error(e.message) }
  // a phone can scan the config unless it is a router's (those carry wg-quick-only lines)
  const scannable = (p: Peer) =>
    p.has_private_key && !p.routed_subnets.length && !p.public_prefixes.length && !p.public_ipv4

  // Disabling the peer that receives the public address cuts its whole LAN off the internet:
  // ask first. Every enable/disable can be undone from its toast.
  const setEnabled = async (p: Peer, enabled: boolean, undo = true) => {
    const exposed = [p.public_ipv4_resolved || (p.public_ipv4 ? "the public IPv4" : ""), ...p.public_prefixes].filter(
      Boolean,
    )
    if (
      !enabled &&
      undo &&
      exposed.length > 0 &&
      !(await confirm({
        title: `Disable ${p.name}?`,
        description: (
          <>
            {p.name} receives <span className="font-mono text-foreground">{exposed.join(", ")}</span>. While it is
            disabled, nothing behind it is reachable on {exposed.length > 1 ? "those addresses" : "that address"}.
          </>
        ),
        confirm: "Disable",
        destructive: true,
      }))
    )
      return
    toggle.mutate(
      { id: p.id, enabled },
      {
        ...onErr,
        onSuccess: (r) => {
          if ((r as MutationResult).apply_errors?.length || !undo) return
          toast.success(`${p.name} ${enabled ? "enabled" : "disabled"}`, {
            duration: 10000,
            action: { label: "Undo", onClick: () => void setEnabled(p, !enabled, false) },
          })
        },
      },
    )
  }

  // Deleting cannot be undone: the keys are gone and the device must be set up again. Say so,
  // say if it is in use right now, and make routers and sites (whole LANs) type the name.
  const deleteConfirm = (p: Peer) => {
    const st = peerState(p, status)
    const seen = seenText(p, status)
    const carries = [
      ...(p.public_ipv4_resolved || p.public_ipv4 ? [p.public_ipv4_resolved || "the public IPv4"] : []),
      ...p.public_prefixes,
      ...p.routed_subnets,
    ]
    return {
      title: `Delete ${p.name}?`,
      description: (
        <span className="grid gap-2">
          <span>
            The peer is removed from the server and its keys are deleted. This cannot be undone: the device has to be
            set up again with a new config.
          </span>
          {st.tone === "on" && <span className="text-foreground">It is connected right now ({seen}).</span>}
          {carries.length > 0 && (
            <span>
              It carries <span className="font-mono text-foreground">{carries.join(", ")}</span>, which stop working
              too.
            </span>
          )}
        </span>
      ),
      confirm: `Delete ${p.name}`,
      destructive: true,
      typeToConfirm: carries.length > 0 ? p.name : undefined,
    }
  }

  // Several peers at once: the same confirmations as for one, then one request per peer.
  const runBulk = async (label: string, list: Peer[], call: (p: Peer) => Promise<unknown>) => {
    setBulkBusy(true)
    const failed: string[] = []
    for (const p of list) {
      try {
        await call(p)
      } catch (e) {
        failed.push(`${p.name}: ${(e as Error).message}`)
      }
    }
    setBulkBusy(false)
    qc.invalidateQueries({ queryKey: ["state"] })
    qc.invalidateQueries({ queryKey: ["plan"] })
    if (failed.length) toast.error(`${label}: ${failed.length} of ${list.length} failed`, { description: failed[0] })
    return failed.length === 0
  }
  const bulkEnable = async (enabled: boolean) => {
    const list = picked.filter((p) => p.enabled !== enabled)
    if (!list.length) return
    const exposing = list.filter((p) => p.public_ipv4 || p.public_prefixes.length)
    if (
      !enabled &&
      exposing.length > 0 &&
      !(await confirm({
        title: `Disable ${list.length === 1 ? list[0].name : `${list.length} peers`}?`,
        description: (
          <>
            {exposing.map((p) => p.name).join(", ")} {exposing.length === 1 ? "receives" : "receive"} public addresses.
            While disabled, nothing behind {exposing.length === 1 ? "it" : "them"} is reachable on those addresses.
          </>
        ),
        confirm: "Disable",
        destructive: true,
      }))
    )
      return
    const ok = await runBulk(enabled ? "Enable" : "Disable", list, (p) =>
      api("PATCH", `/api/peers/${p.id}`, { enabled }),
    )
    if (ok)
      toast.success(
        `${list.length === 1 ? list[0].name : `${list.length} peers`} ${enabled ? "enabled" : "disabled"}`,
        {
          duration: 10000,
          action: {
            label: "Undo",
            onClick: () => void runBulk("Undo", list, (p) => api("PATCH", `/api/peers/${p.id}`, { enabled: !enabled })),
          },
        },
      )
  }
  const bulkDelete = async () => {
    const list = picked
    if (!list.length) return
    if (list.length === 1) {
      if (await confirm(deleteConfirm(list[0]))) del.mutate(list[0].id, onErr)
      setSelected(new Set())
      return
    }
    const carrying = list.filter((p) => p.public_ipv4 || p.public_prefixes.length || p.routed_subnets.length)
    const online = list.filter((p) => peerState(p, status).tone === "on")
    const ok = await confirm({
      title: `Delete ${list.length} peers?`,
      description: (
        <span className="grid gap-2">
          <span>
            <span className="text-foreground">{list.map((p) => p.name).join(", ")}</span> are removed and their keys
            deleted. This cannot be undone: each device has to be set up again.
          </span>
          {online.length > 0 && (
            <span className="text-foreground">Connected right now: {online.map((p) => p.name).join(", ")}.</span>
          )}
          {carrying.length > 0 && (
            <span>
              {carrying.map((p) => p.name).join(", ")} {carrying.length === 1 ? "carries" : "carry"} public addresses or
              LANs, which stop working too.
            </span>
          )}
        </span>
      ),
      confirm: `Delete ${list.length} peers`,
      destructive: true,
      typeToConfirm: carrying.length > 0 ? `delete ${list.length} peers` : undefined,
    })
    if (!ok) return
    if (await runBulk("Delete", list, (p) => api("DELETE", `/api/peers/${p.id}`)))
      toast.success(`${list.length} peers deleted`)
    setSelected(new Set())
  }

  const actionsFor = (p: Peer, qr: boolean) => (
    <div className="flex shrink-0 items-center justify-end gap-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`${qr ? "QR code and config" : "Config"} for ${p.name}`}
            onClick={() => dialogs.showConfig(p.id)}
          >
            {qr ? <QrCodeIcon /> : <FileTextIcon />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{qr ? "QR code to scan with the WireGuard app" : "Show config"}</TooltipContent>
      </Tooltip>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${p.name}`}>
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem onSelect={() => dialogs.showConfig(p.id)}>
            {qr ? <QrCodeIcon /> : <FileTextIcon />} Show config
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => dialogs.open({ peer: p })}>
            <PencilIcon /> Edit
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void setEnabled(p, !p.enabled)}>
            <PowerIcon /> {p.enabled ? "Disable" : "Enable"}
          </DropdownMenuItem>
          {p.has_private_key && (
            <DropdownMenuItem
              onSelect={async () => {
                if (
                  await confirm({
                    title: `Rotate keys for ${p.name}?`,
                    description: (
                      <>
                        New keys are generated and the current config stops working immediately
                        {peerState(p, status).tone === "on" ? `, which disconnects ${p.name} right now` : ""}. The
                        device needs the new config before it can connect again.
                      </>
                    ),
                    confirm: "Rotate keys",
                    destructive: true,
                  })
                )
                  rotate.mutate(p.id, { ...onErr, onSuccess: () => dialogs.showConfig(p.id) })
              }}
            >
              <KeyRoundIcon /> Rotate keys
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={async () => {
              if (await confirm(deleteConfirm(p))) del.mutate(p.id, onErr)
            }}
          >
            <Trash2Icon /> Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <Stat
          tone="mint"
          icon={UsersIcon}
          label="Peers online"
          value={`${online} / ${state.peers.length}`}
          sub={<Fleet peers={state.peers} status={status} />}
        />
        <Stat tone="sky" icon={NetworkIcon} label="Networks" value={state.networks.length} />
        <Stat tone="peach" icon={ArrowDownIcon} label="Sent to peers" value={fmtBytes(tx)} sub={`${fmtBytes(rtx)}/s`} />
        <Stat
          tone="sand"
          icon={ArrowUpIcon}
          label="Received from peers"
          value={fmtBytes(rx)}
          sub={`${fmtBytes(rrx)}/s`}
        />
      </div>

      <Card className="gap-0 pb-0">
        <CardHeader className="flex flex-col gap-4 pb-4 lg:flex-row lg:items-center">
          <div className="grid gap-1 lg:mr-auto">
            <CardTitle>Peers</CardTitle>
            <CardDescription>Devices, servers and site gateways connected to this VPS.</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={filter} onValueChange={setFilter}>
              <SelectTrigger aria-label="Network filter" className="w-full sm:w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All networks</SelectItem>
                {state.networks.map((n) => (
                  <SelectItem key={n.id} value={n.id}>
                    {n.name} <span className="font-mono text-xs text-muted-foreground">{n.iface}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="relative flex-1 sm:flex-none">
              <SearchIcon className="absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
              <Input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                ref={searchRef}
                type="search"
                aria-label="Search peers"
                aria-keyshortcuts="/"
                placeholder="Search…"
                className="w-full pl-8 sm:w-48 lg:pr-8"
              />
              {!q && (
                <kbd className="pointer-events-none absolute top-2 right-2 hidden h-5 items-center rounded bg-chip px-1.5 font-mono text-[11px] text-muted-foreground lg:inline-flex">
                  /
                </kbd>
              )}
            </div>
            <Button onClick={() => dialogs.open({ networkId })} aria-keyshortcuts="n">
              <PlusIcon /> Add peer
              <kbd className="hidden h-5 items-center rounded bg-primary-foreground/15 px-1.5 font-mono text-[11px] lg:inline-flex">
                N
              </kbd>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="px-0 sm:px-0">
          {rows.length === 0 ? (
            <div className="flex flex-col items-center gap-4 px-6 py-14 text-sm text-muted-foreground">
              <UsersIcon className="size-8 opacity-40" />
              {state.peers.length ? (
                <>
                  <span>
                    {q ? (
                      <>
                        No peer matches “{q}”{networkId ? " in this network" : ""}.
                      </>
                    ) : (
                      "No peers in this network yet."
                    )}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setQ("")
                      setFilter("all")
                    }}
                  >
                    Show all peers
                  </Button>
                </>
              ) : (
                <>
                  <span>No peers yet. What do you want to connect?</span>
                  <div className="flex flex-wrap justify-center gap-2">
                    {PEER_TEMPLATES.filter((t) => t.id !== "custom").map((t) => (
                      <Button key={t.id} variant="outline" onClick={() => dialogs.open({ template: t.id, networkId })}>
                        <t.icon /> {t.title}
                      </Button>
                    ))}
                  </div>
                </>
              )}
            </div>
          ) : (
            <>
              <ul className="divide-y lg:hidden">
                {rows.map((p) => {
                  const n = netById(p.network_id)
                  const st = peerState(p, status)
                  return (
                    <li key={p.id} className="grid gap-2 px-4 py-3 sm:px-6">
                      <div className="flex items-start gap-3">
                        <div className="grid min-w-0 flex-1 gap-0.5">
                          <button
                            type="button"
                            className="cursor-pointer truncate rounded-sm text-left font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => dialogs.open({ peer: p })}
                          >
                            <span className="sr-only">Edit </span>
                            {p.name}
                          </button>
                          <span className="flex items-center gap-2 text-xs text-muted-foreground">
                            <StatusDot tone={st.tone} />
                            <span className={cn("font-medium", toneText[st.tone])}>{st.label}</span>
                            {seenText(p, status) && <span className="truncate">{seenText(p, status)}</span>}
                          </span>
                        </div>
                        {actionsFor(p, scannable(p))}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
                        <span>
                          {n?.name} <span className="font-mono text-muted-foreground">{n?.iface}</span>
                        </span>
                        <span className="font-mono">{p.address}</span>
                        <RoutingBadges peer={p} />
                      </div>
                      {p.notes && <span className="truncate text-xs text-muted-foreground">{p.notes}</span>}
                    </li>
                  )
                })}
              </ul>
              <div className="hidden lg:block">
                {picked.length > 0 && (
                  <div
                    role="toolbar"
                    aria-label="Selected peers"
                    className="mx-6 mb-2 flex flex-wrap items-center gap-2 rounded-xl bg-raised px-3 py-2 text-sm"
                  >
                    <span className="mr-auto font-medium">{picked.length} selected</span>
                    <Button size="sm" variant="ghost" disabled={bulkBusy} onClick={() => void bulkEnable(true)}>
                      <PowerIcon /> Enable
                    </Button>
                    <Button size="sm" variant="ghost" disabled={bulkBusy} onClick={() => void bulkEnable(false)}>
                      <PowerIcon /> Disable
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive-text hover:text-destructive-text"
                      disabled={bulkBusy}
                      onClick={() => void bulkDelete()}
                    >
                      <Trash2Icon /> Delete
                    </Button>
                    <Button size="sm" variant="ghost" disabled={bulkBusy} onClick={() => setSelected(new Set())}>
                      Clear
                    </Button>
                  </div>
                )}
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="w-10 pr-0 pl-6">
                        <Checkbox
                          className="relative after:absolute after:-inset-3 after:content-['']"
                          aria-label="Select all shown peers"
                          checked={allPicked ? true : picked.length > 0 ? "indeterminate" : false}
                          onCheckedChange={(v) => setSelected(v === true ? new Set(rows.map((p) => p.id)) : new Set())}
                        />
                      </TableHead>
                      <SortHead label="Peer" k="name" sort={sort} onSort={onSort} className="pl-3" />
                      <SortHead
                        label="Network"
                        k="network"
                        sort={sort}
                        onSort={onSort}
                        className="hidden xl:table-cell"
                      />
                      <SortHead
                        label="Address"
                        k="address"
                        sort={sort}
                        onSort={onSort}
                        className="hidden xl:table-cell"
                      />
                      <TableHead>Routing</TableHead>
                      <SortHead label="Status" k="status" sort={sort} onSort={onSort} />
                      <SortHead label="Transfer" k="transfer" sort={sort} onSort={onSort} className="text-right" />
                      <TableHead className="w-24 pr-6" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((p) => {
                      const n = netById(p.network_id)
                      const s = status?.peers[p.public_key]
                      const st = peerState(p, status)
                      const r = rates[p.public_key]
                      const qr = scannable(p)
                      return (
                        <TableRow
                          key={p.id}
                          data-state={selected.has(p.id) ? "selected" : undefined}
                          className={cn(!p.enabled && "text-muted-foreground")}
                        >
                          <TableCell className="w-10 pr-0 pl-6">
                            <Checkbox
                              className="relative after:absolute after:-inset-3 after:content-['']"
                              aria-label={`Select ${p.name}`}
                              checked={selected.has(p.id)}
                              onCheckedChange={(v) => pick(p.id, v === true)}
                            />
                          </TableCell>
                          <TableCell className="pl-3">
                            <button
                              type="button"
                              // long names are cut short (full name on hover) so the table never scrolls sideways
                              className="block max-w-32 cursor-pointer truncate rounded-sm text-left font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring xl:max-w-40"
                              title={p.name}
                              onClick={() => dialogs.open({ peer: p })}
                            >
                              <span className="sr-only">Edit </span>
                              {p.name}
                            </button>
                            {/* below xl the Network and Address columns fold in here */}
                            <div className="max-w-40 truncate text-xs text-muted-foreground xl:hidden">
                              {n?.name} · <span className="font-mono">{p.address}</span>
                            </div>
                            {p.notes && (
                              <div
                                className="max-w-32 truncate text-xs text-muted-foreground xl:max-w-40"
                                title={p.notes}
                              >
                                {p.notes}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="hidden xl:table-cell">
                            <div className="max-w-36 truncate" title={n ? `${n.name} (${n.iface})` : undefined}>
                              {n?.name} <span className="font-mono text-xs text-muted-foreground">{n?.iface}</span>
                            </div>
                          </TableCell>
                          <TableCell className="hidden font-mono text-xs xl:table-cell">
                            {p.address}
                            {p.address6 && <div className="text-muted-foreground">{p.address6}</div>}
                          </TableCell>
                          <TableCell className="max-w-80 whitespace-normal">
                            <RoutingBadges peer={p} />
                          </TableCell>
                          <TableCell>
                            {/* one line: state and how long ago; the client's address is in the tooltip,
                                for screen readers, and in the peer's config dialog */}
                            <div
                              className="flex items-center gap-2 whitespace-nowrap"
                              title={s?.endpoint ? `${seenText(p, status)} from ${s.endpoint}` : undefined}
                            >
                              <StatusDot tone={st.tone} />
                              <span className={cn("font-medium", toneText[st.tone])}>{st.label}</span>
                              {lastSeen(p, status).at && status ? (
                                <span
                                  className="text-xs text-muted-foreground"
                                  title={lastSeen(p, status).fromLog ? "From the connection log" : undefined}
                                >
                                  {ago(lastSeen(p, status).at, status.now)}
                                  {s?.endpoint && <span className="sr-only"> from {s.endpoint}</span>}
                                </span>
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {/* always two lines tall, so a row doesn't change height as traffic starts and stops */}
                            {s?.handshake ? (
                              <>
                                <div>
                                  ↓{fmtBytes(s.tx)} ↑{fmtBytes(s.rx)}
                                </div>
                                <div className="text-muted-foreground">{fmtBytes((r?.tx ?? 0) + (r?.rx ?? 0))}/s</div>
                              </>
                            ) : (
                              <div className="flex h-[2lh] items-center justify-end text-muted-foreground">—</div>
                            )}
                          </TableCell>
                          <TableCell className="pr-6">{actionsFor(p, qr)}</TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
