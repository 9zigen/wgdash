import { CheckIcon, GlobeIcon, MinusIcon } from "lucide-react"

import { InternetBadge } from "@/components/peer-badges"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { AppState } from "@/lib/api"
import { cn } from "@/lib/utils"

/** Who can open connections to whom, where each peer's internet goes, and what is public. */
export function AccessMatrix({ state }: { state: AppState }) {
  // network by network, in the order of the Networks page, so each one is a single block
  const peers = state.networks.flatMap((n) => state.peers.filter((p) => p.enabled && p.network_id === n.id))
  const startsNet = (i: number) => i > 0 && peers[i - 1].network_id !== peers[i].network_id
  const netLine = "border-l border-l-foreground/[0.12]"
  const net = (id: string) => state.networks.find((n) => n.id === id)
  if (!peers.length) return null
  return (
    <Card>
      <CardHeader>
        <CardTitle>Access matrix</CardTitle>
        <CardDescription>
          Computed from the current rules: which peer (row) can open connections to which peer (column), how each one
          reaches the internet, and what the internet can reach.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Table className="[&_td:first-child]:pl-0 [&_th:first-child]:pl-0">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>From ↓ / to →</TableHead>
              {peers.map((p, i) => (
                <TableHead key={p.id} className={cn("w-10 px-1 text-center", startsNet(i) && netLine)}>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-block max-w-16 cursor-default truncate align-middle text-xs">
                        {p.name}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>
                      {p.name} · {p.address}
                    </TooltipContent>
                  </Tooltip>
                </TableHead>
              ))}
              <TableHead className="border-l border-foreground/[0.07] pl-4">Internet</TableHead>
              <TableHead>Reachable from internet</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {peers.map((a, i) => {
              return (
                <TableRow key={a.id} className={cn(startsNet(i) && "border-t-2 border-t-foreground/[0.12]")}>
                  <TableCell>
                    <div className="font-medium">{a.name}</div>
                    <div className="text-xs text-muted-foreground">{net(a.network_id)?.name}</div>
                  </TableCell>
                  {peers.map((b, j) => (
                    <TableCell key={b.id} className={cn("px-1 text-center", startsNet(j) && netLine)}>
                      {a.id === b.id ? (
                        <span className="text-muted-foreground">·</span>
                      ) : a.reaches.includes(b.id) ? (
                        <CheckIcon
                          className="mx-auto size-4 text-success-text"
                          aria-label={`${a.name} reaches ${b.name}`}
                        />
                      ) : (
                        <MinusIcon
                          className="mx-auto size-4 text-muted-foreground"
                          aria-label={`${a.name} cannot reach ${b.name}`}
                        />
                      )}
                    </TableCell>
                  ))}
                  <TableCell className="border-l border-foreground/[0.07] pl-4">
                    <InternetBadge peer={a} state={state} />
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {a.public_ipv4_resolved && (
                        <Badge variant="public" className="font-mono">
                          <GlobeIcon /> {a.public_ipv4_resolved}
                        </Badge>
                      )}
                      {a.public_prefixes.map((pp) => (
                        <Badge key={pp} variant="public" className="font-mono">
                          <GlobeIcon /> {pp}
                        </Badge>
                      ))}
                      {!a.public_ipv4_resolved && !a.public_prefixes.length && (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}
