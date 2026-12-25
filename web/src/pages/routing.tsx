import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { ArrowRightIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { api, type AppState, type MutationResult, type Network, useApiMutation, usePlan } from "@/lib/api"
import { allows, describeLink, type Links, newRoutesHint, setWay } from "@/lib/links"
import { AccessMatrix } from "@/components/access-matrix"
import { EgressBadge } from "@/pages/networks"

function Code({ children }: { children: React.ReactNode }) {
  return (
    <pre className="overflow-x-auto rounded-lg bg-sunk p-3 font-mono text-xs leading-relaxed whitespace-pre">
      {children}
    </pre>
  )
}

/**
 * Links ticked in this browser whose devices may still have the old config, as "a|b" network ids.
 * The server cannot see which config a device runs, so the reminder stays until it is dismissed.
 */
const NOTES_KEY = "wgdash-link-notes"
const pairKey = (a: string, b: string) => [a, b].sort().join("|")
function loadNotes(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(NOTES_KEY) ?? "[]")
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []
  } catch {
    return []
  }
}

export function RoutingPage({ state }: { state: AppState }) {
  const nets = state.networks
  const qc = useQueryClient()
  const [notes, setNotes] = React.useState(loadNotes)
  const saveNotes = (next: string[]) => {
    setNotes(next)
    try {
      localStorage.setItem(NOTES_KEY, JSON.stringify(next))
    } catch {
      // private mode: the reminder lasts until the page is reloaded
    }
  }
  // only links that still exist, between networks that still exist, with a device left to update
  const reminders = notes.flatMap((key) => {
    const [a, b] = key.split("|").map((id) => nets.find((n) => n.id === id))
    if (!a || !b || !(allows(state, a.id, b.id) || allows(state, b.id, a.id))) return []
    const todo = newRoutesHint(state.peers, a.id, b.id, true)
    return todo ? [{ key, title: describeLink(state, a, b).title, todo }] : []
  })
  const setLinks = useApiMutation(async (next: Links) => {
    const res = await api<MutationResult>("PUT", "/api/links", next)
    // show it right away: the next click builds on these links, so it must not see the old ones
    qc.setQueryData<AppState>(["state"], (s) => s && { ...s, ...next })
    return res
  })
  // A link changes who can reach whom, so say what just changed and keep it one click from undone.
  const toggle = (a: Network, b: Network, open: boolean, undoing = false) => {
    // not the state from when the toast appeared: undoing one box must keep what changed since
    const now = qc.getQueryData<AppState>(["state"]) ?? state
    const next = setWay(now, a.id, b.id, open)
    const { title, description } = describeLink(next, a, b)
    const isNew = open && !allows(now, b.id, a.id)
    setLinks.mutate(next, {
      onError: (e) => toast.error(e.message),
      onSuccess: () => {
        const key = pairKey(a.id, b.id)
        const had = loadNotes()
        const kept = had.filter((k) => k !== key)
        // only the first way between two networks changes their devices' configs; the reminder goes
        // when that link is taken back or removed
        const linked = allows(next, a.id, b.id) || allows(next, b.id, a.id)
        saveNotes((isNew && !undoing) || (had.includes(key) && linked) ? [...kept, key] : kept)
        toast.success(title, {
          description: [description, isNew && !undoing && newRoutesHint(state.peers, a.id, b.id)]
            .filter(Boolean)
            .join(" "),
          duration: 10000,
          action: undoing ? undefined : { label: "Undo", onClick: () => toggle(a, b, !open, true) },
        })
      },
    })
  }
  const plan = usePlan()

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <AccessMatrix state={state} />

      <Card tone="sky">
        <CardHeader>
          <CardTitle>Network links</CardTitle>
          <CardDescription>
            Tick a box to let peers in one network (row) open connections to peers in another (column). Replies always
            get back. Tick both directions to let either side connect; anything not ticked is dropped.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {nets.length < 2 ? (
            <p className="text-sm text-muted-foreground">Add a second network to link networks together.</p>
          ) : (
            <Table className="[&_td:first-child]:pl-0 [&_th:first-child]:pl-0">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>From ↓ / to →</TableHead>
                  {nets.map((n) => (
                    <TableHead key={n.id} className="text-center">
                      {n.name}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {nets.map((a) => (
                  <TableRow key={a.id} className="hover:bg-transparent">
                    <TableCell className="font-medium">
                      {a.name} <span className="font-mono text-xs text-muted-foreground">{a.cidr}</span>
                    </TableCell>
                    {nets.map((b) => (
                      <TableCell key={b.id} className="text-center">
                        {a.id === b.id ? (
                          <span className="text-muted-foreground">—</span>
                        ) : (
                          <Checkbox
                            className="relative after:absolute after:-inset-3 after:content-['']"
                            aria-label={`${a.name} can connect to ${b.name}`}
                            checked={allows(state, a.id, b.id)}
                            disabled={setLinks.isPending}
                            onCheckedChange={(v) => toggle(a, b, v === true)}
                          />
                        )}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {reminders.length > 0 && (
            <div className="mt-4 border-t pt-4">
              <p className="text-sm font-medium">Devices that still need their new config</p>
              <p className="text-sm text-muted-foreground">
                The server applies a link at once, but a device only learns the other network's addresses from its
                config. Until it has the new one, traffic across the link does not get through.
              </p>
              <ul className="mt-2 grid gap-2">
                {reminders.map((r) => (
                  <li key={r.key} className="flex items-start justify-between gap-3 text-sm">
                    <span>
                      <span className="font-medium">{r.title}.</span> {r.todo}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => saveNotes(loadNotes().filter((k) => k !== r.key))}
                    >
                      Done
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </CardContent>
      </Card>

      <Card tone="mint">
        <CardHeader>
          <CardTitle>Traffic paths</CardTitle>
          <CardDescription>Where traffic from each network can go.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          {nets.map((n) => {
            const others = nets
              .filter((o) => o.id !== n.id)
              .map((o) => ({ o, out: allows(state, n.id, o.id), back: allows(state, o.id, n.id) }))
              .filter((l) => l.out || l.back)
            // in an isolated network the LANs behind its peers are out of reach too
            const reach = new Set([...(n.isolate ? [] : [n.id]), ...others.filter((l) => l.out).map((l) => l.o.id)])
            const sites = state.peers.filter((p) => p.enabled && p.routed_subnets.length && reach.has(p.network_id))
            const pubs = state.peers.filter(
              (p) => p.enabled && p.network_id === n.id && (p.public_ipv4_resolved || p.public_prefixes.length),
            )
            const offline = state.peers.filter((p) => p.enabled && p.network_id === n.id && p.no_internet)
            return (
              <div
                key={n.id}
                className="flex flex-wrap items-center gap-2 rounded-xl bg-raised p-3 text-sm [&_[data-slot=badge]]:h-auto [&_[data-slot=badge]]:max-w-full [&_[data-slot=badge]]:[overflow-wrap:anywhere] [&_[data-slot=badge]]:whitespace-normal"
              >
                <span className="font-medium">{n.name}</span>
                <span className="font-mono text-xs text-muted-foreground">{n.cidr}</span>
                <ArrowRightIcon className="size-4 text-muted-foreground" />
                <EgressBadge n={n} state={state} />
                {others.map(({ o, out, back }) => (
                  <Badge key={o.id} variant={out ? "secondary" : "outline"}>
                    {out && back ? "↔" : out ? "→" : "←"} {o.name} <span className="font-mono">{o.cidr}</span>
                    {!out && " (replies only)"}
                  </Badge>
                ))}
                {sites.map((p) => (
                  <Badge key={p.id} variant="outline">
                    site {p.name}: <span className="font-mono">{p.routed_subnets.join(", ")}</span>
                  </Badge>
                ))}
                {pubs.map((p) => (
                  <Badge key={p.id} variant="public">
                    public → {p.name}:{" "}
                    <span className="font-mono">
                      {[p.public_ipv4_resolved, ...p.public_prefixes].filter(Boolean).join(", ")}
                    </span>
                  </Badge>
                ))}
                {offline.length > 0 && (
                  <Badge variant="outline">no internet: {offline.map((p) => p.name).join(", ")}</Badge>
                )}
                {n.isolate && <Badge variant="outline">peer ↔ peer blocked</Badge>}
              </div>
            )
          })}
        </CardContent>
      </Card>

      <Card tone="stone">
        <CardHeader>
          <CardTitle>Applied plan</CardTitle>
          <CardDescription>
            Exactly what wgdash runs on the host (keys redacted). WAN interface:{" "}
            <span className="font-mono text-foreground">{plan.data?.wan || "(none)"}</span>
          </CardDescription>
          <CardAction>
            <Button variant="outline" size="sm" onClick={() => plan.refetch()} disabled={plan.isFetching}>
              <RefreshCwIcon className={plan.isFetching ? "animate-spin" : ""} /> Refresh
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          {plan.data && (
            <Tabs defaultValue="interfaces">
              <TabsList>
                <TabsTrigger value="interfaces">Interfaces</TabsTrigger>
                <TabsTrigger value="routes">Routes &amp; rules</TabsTrigger>
                <TabsTrigger value="nft">nftables</TabsTrigger>
              </TabsList>
              <TabsContent value="interfaces" className="grid gap-4 pt-2">
                {plan.data.interfaces.map((i) => (
                  <div key={i.iface} className="grid gap-2">
                    <div className="font-mono text-sm font-medium">{i.iface}</div>
                    <Code>{i.commands.join("\n")}</Code>
                    <details className="text-sm">
                      <summary className="cursor-pointer text-muted-foreground">WireGuard config</summary>
                      <div className="pt-2">
                        <Code>{i.conf}</Code>
                      </div>
                    </details>
                  </div>
                ))}
              </TabsContent>
              <TabsContent value="routes" className="pt-2">
                <Code>{plan.data.routes.join("\n") || "# none – no site subnets or exit peers"}</Code>
              </TabsContent>
              <TabsContent value="nft" className="pt-2">
                <Code>{plan.data.nft}</Code>
              </TabsContent>
            </Tabs>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
