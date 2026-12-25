import * as React from "react"
import { Building2Icon, CheckCircle2Icon, HouseIcon, MergeIcon, PlusIcon } from "lucide-react"

import { usePeerDialogs } from "@/components/peer-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  type CardTone,
} from "@/components/ui/card"
import type { AppState } from "@/lib/api"
import type { NetworkTemplateId } from "@/lib/templates"

function Scenario({
  icon: Icon,
  title,
  description,
  steps,
  status,
  children,
  tone,
}: {
  tone: CardTone
  icon: React.ElementType
  title: string
  description: string
  steps: React.ReactNode[]
  status?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <Card tone={tone} className="gap-4">
      <CardHeader>
        <div className="mb-1 flex items-center justify-between">
          <div className="flex size-9 items-center justify-center rounded-lg bg-primary/5 text-primary">
            <Icon className="size-4.5" />
          </div>
          {status}
        </div>
        <CardTitle>{title}</CardTitle>
        <CardDescription className="leading-relaxed">{description}</CardDescription>
      </CardHeader>
      <CardContent className="flex-1">
        <ol className="grid gap-2 text-sm">
          {steps.map((s, i) => (
            <li key={i} className="flex gap-2.5">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-raised text-xs font-medium text-foreground/70">
                {i + 1}
              </span>
              <span className="leading-5 text-muted-foreground">{s}</span>
            </li>
          ))}
        </ol>
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">{children}</CardFooter>
    </Card>
  )
}

function Done({ children }: { children: React.ReactNode }) {
  return (
    <Badge variant="success">
      <CheckCircle2Icon /> {children}
    </Badge>
  )
}

export function Scenarios({ state, onNewNetwork }: { state: AppState; onNewNetwork: (t: NetworkTemplateId) => void }) {
  const dialogs = usePeerDialogs()
  const natNet = state.networks.find((n) => n.egress === "nat")
  const bridgeNet = state.networks.find((n) => n.egress === "none")
  const home = state.peers.find((p) => p.public_ipv4 || p.public_prefixes.length)
  const bridgeSites = bridgeNet
    ? state.peers.filter((p) => p.network_id === bridgeNet.id && p.routed_subnets.length)
    : []
  const comboSites = natNet
    ? state.peers.filter((p) => p.network_id === natNet.id && p.no_internet && p.routed_subnets.length)
    : []

  const needNat = !natNet && (
    <Button variant="outline" onClick={() => onNewNetwork("access")}>
      <PlusIcon /> Create remote-access network
    </Button>
  )

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Scenario
        tone="peach"
        icon={HouseIcon}
        title="Home router with a static IP"
        description="Your home router takes over the VPS's public IPv4 – every port – and gets a routed public IPv6 prefix. Real client IPs, no IPv6 NAT."
        status={home && <Done>{home.name}</Done>}
        steps={[
          "Add the router with the “Home router · static IP” role.",
          "Set up the router: MikroTik gets a ready RouterOS script (test mode first), others a WireGuard config.",
          "Delegate the IPv6 prefix to your LAN and allow the ports in your provider's firewall.",
        ]}
      >
        {needNat ||
          (home?.public_ipv4 ? (
            // only one peer can hold the VPS's public IPv4, so say who has it instead of a dead button
            <p className="text-xs leading-relaxed text-muted-foreground">
              <span className="text-foreground">{home.name}</span> holds the public IPv4 – only one peer can.
            </p>
          ) : (
            <Button variant="outline" onClick={() => dialogs.open({ template: "home", networkId: natNet!.id })}>
              <PlusIcon /> Add home router
            </Button>
          ))}
      </Scenario>

      <Scenario
        tone="mint"
        icon={Building2Icon}
        title="Bridge LANs, no internet"
        description="Two or more sites reach each other's LANs through the VPS. Nothing in the bridge reaches the internet."
        status={bridgeSites.length >= 2 && <Done>{bridgeSites.length} sites</Done>}
        steps={[
          "Create a “Private LAN bridge” network (egress: none).",
          "Add each site with the “Site · LAN bridge” role and its LAN subnet. Pick Routed if it is the LAN's router.",
          "Run the config on each site's router so the LANs route to each other.",
        ]}
      >
        {bridgeNet ? (
          <Button variant="outline" onClick={() => dialogs.open({ template: "site", networkId: bridgeNet.id })}>
            <PlusIcon /> Add a site
          </Button>
        ) : (
          <Button variant="outline" onClick={() => onNewNetwork("bridge")}>
            <PlusIcon /> Create bridge network
          </Button>
        )}
      </Scenario>

      <Scenario
        tone="sky"
        icon={MergeIcon}
        title="Combination"
        description="A home router with the static IP plus bridged sites. The sites reach the home LAN and its public prefix, but not the internet."
        status={home && comboSites.length > 0 && <Done>{comboSites.length + 1} sites</Done>}
        steps={[
          <>Keep everything in one VPS-NAT network{natNet && <> (“{natNet.name}”)</>}.</>,
          "Add the home router with the static-IP role.",
          "Add each site with the site role – internet stays off for them. (Or link a separate bridge network under Routing.)",
        ]}
      >
        {needNat || (
          <>
            {!home && (
              <Button variant="outline" onClick={() => dialogs.open({ template: "home", networkId: natNet!.id })}>
                <HouseIcon /> Home router
              </Button>
            )}
            <Button variant="outline" onClick={() => dialogs.open({ template: "site", networkId: natNet!.id })}>
              <Building2Icon /> Add site
            </Button>
          </>
        )}
      </Scenario>
    </div>
  )
}
