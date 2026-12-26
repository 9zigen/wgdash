import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { api, type AppState, type MutationResult, type Network, useApiMutation, usePlan } from "@/lib/api"
import { allows, describeLink, type Links, newRoutesHint, pairKey, setWay } from "@/lib/links"
import { AccessMatrix, behindNames, clearOfHeader } from "@/components/access-matrix"
import { TrafficMap } from "@/components/traffic-map"
import { changes, describeChanges } from "@/lib/access"
import { cn } from "@/lib/utils"

/** The first column of the links: it stays in view when the table scrolls sideways. */
const names = cn("sticky left-0 z-10 max-sm:max-w-32", behindNames, "before:bg-tint-sky")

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
    // with names: on a phone, the matrix that shows it may be out of view
    const did = changes(now, next)
    const who = did.gained.size || did.lost.size ? describeChanges(now, did, true) : description
    setLinks.mutate(next, {
      onError: (e) => toast.error(e.message),
      onSuccess: () => {
        setFollowed(a.id)
        const key = pairKey(a.id, b.id)
        const had = loadNotes()
        const kept = had.filter((k) => k !== key)
        // only the first way between two networks changes their devices' configs; the reminder goes
        // when that link is taken back or removed
        const linked = allows(next, a.id, b.id) || allows(next, b.id, a.id)
        saveNotes((isNew && !undoing) || (had.includes(key) && linked) ? [...kept, key] : kept)
        toast.success(title, {
          description: [who, isNew && !undoing && newRoutesHint(state.peers, a.id, b.id)].filter(Boolean).join(" "),
          duration: 10000,
          action: undoing ? undefined : { label: "Undo", onClick: () => toggle(a, b, !open, true) },
        })
      },
    })
  }
  const plan = usePlan()
  // The network the map follows. A link that changes puts its network there, so the new line is seen.
  const [followed, setFollowed] = React.useState<string | null>(null)

  // The box under the pointer or the keyboard focus, as [from, to]. The matrix and the map show what it would do.
  const [pointed, setPointed] = React.useState<[string, string] | null>(null)
  const next = pointed && setWay(state, pointed[0], pointed[1], !allows(state, pointed[0], pointed[1]))
  const preview = next ? changes(state, next) : undefined
  const nameOf = (id: string) => nets.find((n) => n.id === id)?.name ?? id

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <AccessMatrix
        state={state}
        preview={preview}
        newLinks={reminders.map((r) => r.key)}
        onAllow={(a, b) => {
          setPointed(null)
          toggle(a, b, true)
        }}
        onPoint={setPointed}
        pending={setLinks.isPending}
      />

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
            <div className={cn("[&>[data-slot=table-container]]:scroll-pl-36", clearOfHeader)}>
              {/* above the boxes, as the matrix may be out of view; keeps its line, so they don't move */}
              <p className="mb-2 min-h-[2lh] text-sm text-muted-foreground sm:min-h-[1lh] pointer-coarse:hidden">
                {!preview && "Point at a box to see what it would change."}
                {/* only what a box would do is news, not the hint that comes back after it */}
                <span role="status">
                  {pointed &&
                    preview &&
                    `From ${nameOf(pointed[0])} to ${nameOf(pointed[1])}: ${describeChanges(state, preview)}`}
                </span>
              </p>
              <Table aria-label="Network links" className="[&_td:first-child]:pl-0 [&_th:first-child]:pl-0">
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead scope="col" className={names}>
                      From ↓ / to →
                    </TableHead>
                    {nets.map((n) => (
                      <TableHead key={n.id} scope="col" className="text-center">
                        {n.name}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {nets.map((a) => (
                    <TableRow key={a.id} className="hover:bg-transparent">
                      <th scope="row" className={cn(names, "p-2 text-left align-middle wrap-anywhere")}>
                        <div className="font-medium">{a.name}</div>
                        <div className="font-mono text-xs font-normal text-muted-foreground">{a.cidr}</div>
                      </th>
                      {nets.map((b) => (
                        <TableCell
                          key={b.id}
                          className="text-center [&:has([role=checkbox])]:pr-2"
                          onPointerEnter={(e) => e.pointerType === "mouse" && a.id !== b.id && setPointed([a.id, b.id])}
                          onPointerLeave={() => setPointed(null)}
                        >
                          {a.id === b.id ? (
                            // the same dot as in the matrix, where a dash means no access
                            <span className="text-muted-foreground">·</span>
                          ) : (
                            <Checkbox
                              className="relative after:absolute after:-inset-3 after:content-['']"
                              aria-label={`${a.name} can connect to ${b.name}`}
                              checked={allows(state, a.id, b.id)}
                              disabled={setLinks.isPending}
                              onFocus={(e) => e.target.matches(":focus-visible") && setPointed([a.id, b.id])}
                              onBlur={() => setPointed(null)}
                              onCheckedChange={(v) => {
                                // done: showing how to undo it right away would only confuse
                                setPointed(null)
                                toggle(a, b, v === true)
                              }}
                            />
                          )}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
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
          <CardDescription>
            Where the VPS lets traffic from each network go. A device's own AllowedIPs can leave some of it out.
            {nets.length > 1 && " Select a network to follow it."}
          </CardDescription>
        </CardHeader>
        <CardContent className="@container">
          <TrafficMap
            state={state}
            shown={followed}
            onShow={setFollowed}
            newLinks={reminders.map((r) => r.key)}
            preview={
              pointed && next && preview
                ? {
                    from: pointed[0],
                    to: pointed[1],
                    links: next,
                    noticed: preview.gained.size + preview.lost.size > 0,
                  }
                : undefined
            }
          />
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
                      <summary className="cursor-pointer py-1 text-muted-foreground">WireGuard config</summary>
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
