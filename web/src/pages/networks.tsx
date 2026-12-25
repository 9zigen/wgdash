import * as React from "react"
import {
  ArrowLeftIcon,
  EllipsisIcon,
  GlobeIcon,
  NetworkIcon,
  PencilIcon,
  PlusIcon,
  RouteIcon,
  Trash2Icon,
  UserLockIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useConfirm } from "@/components/confirm"
import { Field, MoreToggle, SwitchRow } from "@/components/field"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle, TONE_CYCLE, toneClass } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Scenarios } from "@/components/scenarios"
import { api, type AppState, type Egress, type Network, useApiMutation } from "@/lib/api"
import { NETWORK_TEMPLATES, type NetworkTemplateId } from "@/lib/templates"
import { cn } from "@/lib/utils"

function uniqueName(state: AppState, base: string) {
  if (!base) return ""
  let name = base
  for (let i = 2; state.networks.some((n) => n.name === name); i++) name = `${base}-${i}`
  return name
}

export function EgressBadge({ n, state }: { n: Network; state: AppState }) {
  if (n.egress === "nat")
    return (
      <Badge variant="secondary">
        <GlobeIcon /> VPS NAT
      </Badge>
    )
  if (n.egress === "peer")
    return (
      <Badge variant="secondary">
        <RouteIcon /> via {state.peers.find((p) => p.id === n.exit_peer_id)?.name ?? "?"}
      </Badge>
    )
  return (
    <Badge variant="outline" title="No internet through this network">
      <NetworkIcon /> private only
    </Badge>
  )
}

export function IsolatedBadge() {
  return (
    <Badge variant="outline" title="Its peers can't reach each other">
      <UserLockIcon /> isolated
    </Badge>
  )
}

export function NetworksPage({ state }: { state: AppState }) {
  const [editing, setEditing] = React.useState<{ network?: Network; template?: NetworkTemplateId } | null>(null)
  const confirm = useConfirm()
  const peerNames = (id: string) =>
    state.peers
      .filter((p) => p.network_id === id)
      .map((p) => p.name)
      .join(", ")
  const del = useApiMutation((id: string) => api("DELETE", `/api/networks/${id}`), { success: "Network deleted" })
  const countOf = (id: string) => state.peers.filter((p) => p.network_id === id).length
  const nameButton = (n: Network, cls?: string) => (
    <button
      type="button"
      className={cn(
        "cursor-pointer rounded-sm text-left font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
        cls,
      )}
      onClick={() => setEditing({ network: n })}
    >
      <span className="sr-only">Edit </span>
      {n.name}
    </button>
  )

  const actionsFor = (n: Network, count: number) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${n.name}`}>
          <EllipsisIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => setEditing({ network: n })}>
          <PencilIcon /> Edit
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabled={state.networks.length === 1}
          onSelect={async () => {
            if (
              await confirm({
                title: `Delete ${n.name}?`,
                description: count ? (
                  <>
                    The interface <span className="font-mono">{n.iface}</span> is removed, and{" "}
                    {count === 1 ? "its peer is" : `its ${count} peers are`} deleted with it:{" "}
                    <span className="text-foreground">{peerNames(n.id)}</span>. Their configs stop working and cannot be
                    restored except from a backup.
                  </>
                ) : (
                  <>
                    The interface <span className="font-mono">{n.iface}</span> is removed.
                  </>
                ),
                confirm: count ? `Delete ${n.name} and its peers` : "Delete",
                destructive: true,
                typeToConfirm: count ? n.name : undefined,
              })
            )
              del.mutate(n.id, { onError: (e) => toast.error(e.message) })
          }}
        >
          <Trash2Icon /> Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <Card className="gap-0 pb-0">
        <CardHeader className="flex flex-col gap-4 pb-4 sm:flex-row sm:items-center">
          <div className="grid gap-1 sm:mr-auto">
            <CardTitle>Networks</CardTitle>
            <CardDescription>
              Each network is its own WireGuard interface, subnet and UDP port, with its own internet egress.
            </CardDescription>
          </div>
          <Button onClick={() => setEditing({})}>
            <PlusIcon /> Add network
          </Button>
        </CardHeader>
        <CardContent className="px-0 sm:px-0">
          {/* phones and narrow windows: one compact row per network, actions always in reach */}
          <ul className="divide-y lg:hidden">
            {state.networks.map((n) => {
              const count = countOf(n.id)
              return (
                <li key={n.id} className="grid gap-2 px-4 py-3 sm:px-6">
                  <div className="flex items-start gap-3">
                    <div className="grid min-w-0 flex-1 gap-0.5">
                      {nameButton(n, "truncate")}
                      <span className="font-mono text-xs text-muted-foreground">
                        {n.iface} :{n.port}/udp · {count === 1 ? "1 peer" : `${count} peers`}
                      </span>
                    </div>
                    {actionsFor(n, count)}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
                    <span className="font-mono">{n.cidr}</span>
                    {n.cidr6 && <span className="font-mono">{n.cidr6}</span>}
                    <EgressBadge n={n} state={state} />
                    {n.isolate && <IsolatedBadge />}
                    <Badge variant="outline">MTU {n.mtu}</Badge>
                  </div>
                </li>
              )
            })}
          </ul>
          <div className="hidden lg:block">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="pl-6">Name</TableHead>
                  <TableHead>Interface</TableHead>
                  <TableHead>Subnets</TableHead>
                  <TableHead>Server IP</TableHead>
                  <TableHead>Egress</TableHead>
                  <TableHead>Peers</TableHead>
                  <TableHead>Options</TableHead>
                  <TableHead className="w-12 pr-6" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.networks.map((n) => {
                  const count = countOf(n.id)
                  return (
                    <TableRow key={n.id}>
                      <TableCell className="pl-6">{nameButton(n)}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {n.iface} <span className="text-muted-foreground">:{n.port}/udp</span>
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {n.cidr}
                        {n.cidr6 && <div className="text-muted-foreground">{n.cidr6}</div>}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {n.server_ip}
                        {n.server_ip6 && <div className="text-muted-foreground">{n.server_ip6}</div>}
                      </TableCell>
                      <TableCell>
                        <EgressBadge n={n} state={state} />
                      </TableCell>
                      <TableCell className="tabular-nums">{count}</TableCell>
                      <TableCell>
                        <div className="flex gap-1">
                          {n.isolate && <IsolatedBadge />}
                          <Badge variant="outline">MTU {n.mtu}</Badge>
                        </div>
                      </TableCell>
                      <TableCell className="pr-6">{actionsFor(n, count)}</TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-1">
        <h2 className="text-lg font-semibold">Scenarios</h2>
        <p className="text-sm text-muted-foreground">
          Common setups, wired up with a click. Everything stays editable.
        </p>
      </div>
      <Scenarios state={state} onNewNetwork={(template) => setEditing({ template })} />

      {editing && (
        <NetworkDialog
          state={state}
          network={editing.network ?? null}
          template={editing.template}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  )
}

function NetworkDialog({
  state,
  network,
  template,
  onClose,
}: {
  state: AppState
  network: Network | null
  template?: NetworkTemplateId
  onClose: () => void
}) {
  const defaults = React.useMemo(() => {
    let i = 0
    while (state.networks.some((n) => n.iface === `wg${i}`)) i++
    let port = 51820
    while (state.networks.some((n) => n.port === port)) port++
    return { iface: `wg${i}`, port, cidr: `10.${8 + i}.0.0/24` }
  }, [state.networks])

  const confirm = useConfirm()
  const tpl = NETWORK_TEMPLATES.find((t) => t.id === template)
  const [picked, setPicked] = React.useState<NetworkTemplateId>(template ?? "access")
  // like adding a peer: say what the network is for first, then fill in the details
  const [step, setStep] = React.useState<"pick" | "form">(network || template ? "form" : "pick")
  const pickedTpl = NETWORK_TEMPLATES.find((t) => t.id === picked)
  const [f, setF] = React.useState({
    name: network?.name ?? uniqueName(state, tpl?.values.name ?? (template ? "" : "remote")),
    iface: network?.iface ?? defaults.iface,
    port: String(network?.port ?? defaults.port),
    cidr: network?.cidr ?? defaults.cidr,
    cidr6: network?.cidr6 ?? "",
    mtu: String(network?.mtu ?? 1420),
    dns: network?.dns ?? "",
    egress: (network?.egress ?? tpl?.values.egress ?? "nat") as Egress,
    exit_peer_id: network?.exit_peer_id ?? "",
    isolate: network?.isolate ?? false,
  })
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }))
  // interface, MTU, IPv6 and DNS rarely change: they wait behind "More options" unless already customised
  const [more, setMore] = React.useState(() => !!network && (!!network.cidr6 || !!network.dns || network.mtu !== 1420))
  const [err, setErr] = React.useState("")
  const peers = network ? state.peers.filter((p) => p.network_id === network.id) : []

  // like the peer form: closing with unsaved input asks first. The baseline is the form as it
  // looked when it opened (after a template filled it in).
  const pristine = React.useRef("")
  React.useEffect(() => {
    if (step === "form") pristine.current = JSON.stringify(f)
  }, [step]) // only on entering the form: later edits must not move the baseline
  const close = async () => {
    const dirty = step === "form" && pristine.current !== "" && JSON.stringify(f) !== pristine.current
    if (
      dirty &&
      !(await confirm({
        title: network ? `Discard changes to ${network.name}?` : "Discard this network?",
        description: "What you entered in the form is lost.",
        confirm: "Discard",
        destructive: true,
      }))
    )
      return
    onClose()
  }

  const save = useApiMutation(
    () => {
      const body = {
        ...f,
        port: Number(f.port),
        mtu: Number(f.mtu),
        exit_peer_id: f.egress === "peer" ? f.exit_peer_id : "",
      }
      return network ? api("PUT", `/api/networks/${network.id}`, body) : api("POST", "/api/networks", body)
    },
    { success: network ? "Network saved" : "Network created", onSuccess: onClose },
  )

  return (
    <Dialog open onOpenChange={(o) => !o && void close()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {step === "form" && !network && !template && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="-ml-2"
                onClick={() => setStep("pick")}
                aria-label="Back"
              >
                <ArrowLeftIcon />
              </Button>
            )}
            {network
              ? `Edit ${network.name}`
              : step === "pick"
                ? "What is the network for?"
                : `New ${pickedTpl?.title ?? "network"}`}
          </DialogTitle>
          <DialogDescription>
            {network
              ? "Its own WireGuard interface, subnet and UDP port."
              : step === "pick"
                ? "Each network is a new WireGuard interface with its own subnet and UDP port. Everything stays editable."
                : pickedTpl?.description}
          </DialogDescription>
        </DialogHeader>
        {step === "pick" ? (
          <div className="grid gap-3">
            {NETWORK_TEMPLATES.map((t, i) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setPicked(t.id)
                  setF((x) => ({
                    ...x,
                    egress: (t.values.egress ?? x.egress) as Egress,
                    name:
                      t.values.name &&
                      (!x.name || NETWORK_TEMPLATES.some((o) => x.name.startsWith(o.values.name ?? "\0")))
                        ? uniqueName(state, t.values.name)
                        : x.name,
                  }))
                  setStep("form")
                }}
                className={cn(
                  "group flex items-start gap-3 rounded-2xl p-4 text-left transition-[filter] outline-none hover:brightness-[0.97] focus-visible:ring-2 focus-visible:ring-ring dark:hover:brightness-125",
                  toneClass[TONE_CYCLE[i % TONE_CYCLE.length]],
                )}
              >
                <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-raised text-foreground transition-colors group-hover:bg-primary group-hover:text-primary-foreground">
                  <t.icon className="size-4.5" />
                </div>
                <div className="grid gap-1">
                  <span className="text-sm font-semibold">{t.title}</span>
                  <span className="text-sm text-muted-foreground">{t.description}</span>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <form
            id="net-form"
            className="grid gap-5"
            onSubmit={(e) => {
              e.preventDefault()
              setErr("")
              save.mutate(undefined, { onError: (e) => setErr(e.message) })
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name" htmlFor="n-name" className="sm:col-span-2">
                <Input id="n-name" value={f.name} onChange={(e) => set("name", e.target.value)} required autoFocus />
              </Field>
              <Field label="Listen port (UDP)" hint="Open it in your provider's firewall.">
                <Input type="number" value={f.port} onChange={(e) => set("port", e.target.value)} />
              </Field>
              <Field label="IPv4 subnet">
                <Input className="font-mono" value={f.cidr} onChange={(e) => set("cidr", e.target.value)} />
              </Field>
            </div>

            <Field
              label="Internet egress"
              hint={
                !network
                  ? "To use an exit peer, create the network and add the peer first."
                  : f.egress === "peer"
                    ? "The exit peer gets AllowedIPs 0.0.0.0/0 on the server, and its config includes forwarding and NAT rules. If it goes offline, internet traffic is dropped rather than leaking via the VPS."
                    : undefined
              }
            >
              <Select value={f.egress} onValueChange={(v) => set("egress", v as Egress)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="nat">VPS – NAT out of the WAN interface</SelectItem>
                  <SelectItem value="peer" disabled={!peers.length}>
                    Exit peer – route through a peer in this network
                  </SelectItem>
                  <SelectItem value="none">None – private network only</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            {f.egress === "peer" && (
              <Field label="Exit peer">
                <Select value={f.exit_peer_id} onValueChange={(v) => set("exit_peer_id", v)}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Choose a peer…" />
                  </SelectTrigger>
                  <SelectContent>
                    {peers.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name} <span className="font-mono text-xs text-muted-foreground">{p.address}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}

            <SwitchRow
              title="Isolate peers"
              description="Peers in this network can't reach each other or the LANs behind each other."
            >
              <Switch checked={f.isolate} onCheckedChange={(v) => set("isolate", v)} />
            </SwitchRow>

            <MoreToggle
              open={more}
              onToggle={() => setMore((m) => !m)}
              controls="net-more"
              summary={
                <>
                  <span className="font-mono">{f.iface || "–"}</span>, MTU {f.mtu || "–"},{" "}
                  {f.cidr6 ? <span className="font-mono">{f.cidr6}</span> : "no IPv6"},{" "}
                  {f.dns ? `DNS ${f.dns}` : "server DNS"}
                </>
              }
            />
            <div id="net-more" className="contents">
              {more && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Interface">
                    <Input className="font-mono" value={f.iface} onChange={(e) => set("iface", e.target.value)} />
                  </Field>
                  <Field label="MTU">
                    <Input type="number" value={f.mtu} onChange={(e) => set("mtu", e.target.value)} />
                  </Field>
                  <Field label="IPv6 subnet (optional)">
                    <Input
                      className="font-mono"
                      value={f.cidr6}
                      onChange={(e) => set("cidr6", e.target.value)}
                      placeholder="e.g. fd42:42:42::/64"
                    />
                  </Field>
                  <Field label="Client DNS (optional)">
                    <Input value={f.dns} onChange={(e) => set("dns", e.target.value)} placeholder="server default" />
                  </Field>
                </div>
              )}
            </div>

            {network && (f.cidr !== network.cidr || f.cidr6 !== network.cidr6) && (
              <Alert variant="warning">
                <AlertDescription>
                  Changing the subnet renumbers every peer – client configs must be re-downloaded.
                </AlertDescription>
              </Alert>
            )}
            {err && (
              <Alert variant="destructive">
                <AlertDescription>{err}</AlertDescription>
              </Alert>
            )}
          </form>
        )}
        {step === "form" && (
          <DialogFooter sticky>
            <Button variant="outline" onClick={() => void close()}>
              Cancel
            </Button>
            <Button type="submit" form="net-form" disabled={save.isPending}>
              {network ? "Save" : "Create network"}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
