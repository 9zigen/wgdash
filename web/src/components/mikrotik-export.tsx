import * as React from "react"
import {
  Building2Icon,
  CheckIcon,
  DownloadIcon,
  FlaskConicalIcon,
  GlobeIcon,
  HouseIcon,
  RouterIcon,
  ShieldAlertIcon,
  type LucideIcon,
} from "lucide-react"

import { Field, SwitchRow } from "@/components/field"
import { Cmd, download, Step, UndoScript, Updated } from "@/components/setup-parts"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { CopyButton } from "@/components/ui/copy-button"
import { CodeBlock } from "@/components/ui/code-block"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { api, type Peer } from "@/lib/api"
import { toList } from "@/lib/format"
import { isV6 } from "@/lib/templates"
import { cn } from "@/lib/utils"

type Mode = "inbound" | "full" | "wan" | "site"

const MODE_HELP: Record<Mode, string> = {
  inbound:
    "Safe first test: the public IPv4 and IPv6 prefix reach your network and replies return through the VPS, but your LAN keeps browsing via your ISP over IPv4. Only IPv6 from the new public prefix uses the VPS. Nothing existing is changed.",
  full: "Internet from the LAN subnets you list below leaves from the VPS's public IP, using wgdash's own routing table and firewall rules for the tunnel. Subnets you don't list keep using your ISP. Private destinations (other tunnels, 10/8, 172.16/12, 192.168/16, 100.64/10, ULA) still use your existing routes.",
  site: "Joins this router's LAN to the other sites and nothing more. Only the VPN networks go through the tunnel; the router's internet connection, NAT and firewall stay exactly as they are.",
  wan: "The tunnel becomes your internet uplink. It joins the WAN interface list, so the firewall, NAT and port-forward rules you already have apply to it, and all internet traffic (the router's own included) goes through the VPS. wgdash adds no firewall rules of its own.",
}

// The four ways to set up the router, each with the one line that tells them apart.
const MODES: { id: Mode; title: string; sub: string; icon: LucideIcon }[] = [
  { id: "inbound", title: "Test", sub: "Inbound only, the LAN keeps its ISP", icon: FlaskConicalIcon },
  { id: "full", title: "Full", sub: "Chosen subnets browse through the VPS", icon: GlobeIcon },
  { id: "wan", title: "Regular WAN", sub: "All internet goes through the VPS", icon: RouterIcon },
  { id: "site", title: "Site", sub: "LAN to LAN, internet untouched", icon: Building2Icon },
]

// The script options are remembered per peer in this browser, so coming back to regenerate the
// script starts from what was used last time instead of the defaults.
function loadSaved(key: string): Record<string, unknown> {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "{}")
    return v && typeof v === "object" ? v : {}
  } catch {
    return {}
  }
}

export function MikroTikExport({
  peer,
  networkCidr,
  onTaken,
}: {
  peer: Peer
  networkCidr?: string
  /** the script was copied or downloaded, so it will run soon */
  onTaken: () => void
}) {
  const storeKey = `wgdash-mikrotik-${peer.id}`
  const routed4 = peer.routed_subnets.filter((s) => !isV6(s))
  // a peer without public addresses is a site: its router only needs the LAN-to-LAN part
  const suggested: Mode = peer.public_ipv4 || peer.public_prefixes.length ? "inbound" : "site"
  const [o, setO] = React.useState(() => {
    const defaults = {
      mode: suggested as Mode,
      iface: "wg-vps",
      listen_port: "13232",
      lan_iface: "bridge",
      lan_subnets: routed4.join(", "),
      ipv6_inbound: false,
      dmz_host: "",
      wan_list: "WAN",
      isp_iface: "pppoe-out1",
      keep_isp_inbound: false,
    }
    const saved = loadSaved(storeKey)
    const out: Record<string, unknown> = { ...defaults }
    for (const [k, d] of Object.entries(defaults)) {
      if (typeof saved[k] === typeof d) out[k] = saved[k]
    }
    if (!((out.mode as string) in MODE_HELP)) out.mode = defaults.mode
    return out as typeof defaults
  })
  const set = <K extends keyof typeof o>(k: K, v: (typeof o)[K]) => setO((x) => ({ ...x, [k]: v }))
  React.useEffect(() => {
    try {
      localStorage.setItem(storeKey, JSON.stringify(o))
    } catch {
      // private mode or a full store: the options just aren't remembered
    }
  }, [o, storeKey])
  // subnets the VPN can reach behind this router that keep their internet on the ISP
  const viaVps = toList(o.lan_subnets)
  const ispOnly = routed4.filter((s) => !viaVps.includes(s))
  const [out, setOut] = React.useState<{ script: string; removal: string } | null>(null)
  const [err, setErr] = React.useState("")
  const [fresh, setFresh] = React.useState(0)
  const hasV6 = peer.public_prefixes.some(isV6)

  React.useEffect(() => {
    const t = setTimeout(() => {
      api<{ script: string; removal: string }>("POST", `/api/peers/${peer.id}/mikrotik`, {
        ...o,
        listen_port: Number(o.listen_port) || 0,
        lan_subnets: toList(o.lan_subnets),
      }).then(
        (r) => {
          setOut((prev) => {
            // say so when a change rewrote the script, so it's clear the download is current
            if (prev && prev.script !== r.script) setFresh((n) => n + 1)
            return r
          })
          setErr("")
        },
        (e) => setErr(e.message),
      )
    }, 250)
    return () => clearTimeout(t)
  }, [o, peer.id])

  const file = `wgdash-${o.iface}.rsc`

  return (
    <div className="grid gap-4">
      <Field label="Mode" hint={MODE_HELP[o.mode]}>
        <ToggleGroup
          type="single"
          value={o.mode}
          onValueChange={(v) => v && set("mode", v as Mode)}
          className="grid w-full grid-cols-2 gap-2 sm:grid-cols-4"
        >
          {MODES.map((m) => {
            const on = o.mode === m.id
            return (
              <ToggleGroupItem
                key={m.id}
                value={m.id}
                className={cn(
                  "relative h-auto min-h-0 flex-col items-start justify-start gap-1 rounded-xl px-3 py-2.5 text-left whitespace-normal text-foreground first:rounded-xl last:rounded-xl",
                  "bg-sunk hover:bg-chip hover:text-foreground",
                  "data-[state=on]:bg-tint-sky data-[state=on]:shadow-none data-[state=on]:hover:bg-tint-sky dark:data-[state=on]:bg-tint-sky",
                )}
              >
                <span className="flex w-full items-center gap-2">
                  <m.icon className={cn("size-4", on ? "text-foreground" : "text-muted-foreground")} />
                  <span className="font-semibold">{m.title}</span>
                  {on && (
                    <CheckIcon className="ml-auto size-4 text-foreground motion-safe:animate-in motion-safe:duration-200 motion-safe:zoom-in-50" />
                  )}
                </span>
                <span className="text-xs leading-snug font-normal text-muted-foreground">{m.sub}</span>
                {m.id === suggested && (
                  <span className="text-[11px] font-medium text-success-text">Suggested for this peer</span>
                )}
              </ToggleGroupItem>
            )
          })}
        </ToggleGroup>
      </Field>

      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="New interface" hint="Must not exist yet.">
          <Input className="font-mono" value={o.iface} onChange={(e) => set("iface", e.target.value)} />
        </Field>
        <Field label="Local listen port" hint="One that your other WireGuard interfaces don't use.">
          <Input type="number" value={o.listen_port} onChange={(e) => set("listen_port", e.target.value)} />
        </Field>
        {o.mode !== "site" && (
          <Field label="LAN interface" hint={hasV6 ? "The IPv6 prefix is advertised here." : "Usually the bridge."}>
            <Input className="font-mono" value={o.lan_iface} onChange={(e) => set("lan_iface", e.target.value)} />
          </Field>
        )}
      </div>

      {o.mode === "site" && (
        <Alert>
          <HouseIcon />
          <AlertDescription>
            <p>
              {peer.routed_subnets.length > 0 ? (
                <>
                  This site announces{" "}
                  <span className="font-mono text-foreground">{peer.routed_subnets.join(", ")}</span> and is{" "}
                  {peer.site_nat
                    ? "set to masquerade: devices from the other sites appear in its LAN as the router"
                    : "routed: both sides see each other's real addresses"}
                  . Change either under “LAN behind this peer” in the peer's settings.
                </>
              ) : (
                <>
                  This peer has no LAN subnet in wgdash, so its devices reach the other sites as the router and cannot
                  be reached from them. To make it two-way, add the subnet under “LAN behind this peer” in the peer's
                  settings.
                </>
              )}
            </p>
          </AlertDescription>
        </Alert>
      )}

      {o.mode === "full" && (
        <Field
          label="Subnets that use the VPS for internet"
          hint={
            <>
              Only devices in these IPv4 subnets browse through the VPS; every other subnet on the router keeps using
              your ISP. This is separate from “LAN behind this peer” in the peer's settings, which decides what VPN
              devices can reach.
              {ispOnly.length > 0 && (
                <>
                  {" "}
                  Reachable from the VPN, internet stays on the ISP:{" "}
                  <span className="font-mono text-foreground">{ispOnly.join(", ")}</span>.
                </>
              )}
            </>
          }
        >
          <Input
            className="font-mono"
            value={o.lan_subnets}
            onChange={(e) => set("lan_subnets", e.target.value)}
            placeholder="192.168.88.0/24"
          />
        </Field>
      )}

      {o.mode === "wan" && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Internet uplinks"
            hint="Your ISP connections, in order of preference, separated by commas. Use the interface name for PPPoE and the gateway address for Ethernet or DHCP uplinks. With more than one, the tunnel moves to the next when an uplink fails."
            className="content-start"
          >
            <Input
              className="font-mono"
              value={o.isp_iface}
              onChange={(e) => set("isp_iface", e.target.value)}
              placeholder="pppoe-out1, 192.168.100.1"
            />
          </Field>
          <Field
            label="WAN interface list"
            hint="The list your firewall rules use for the internet side (WAN in the default configuration)."
            className="content-start"
          >
            <Input className="font-mono" value={o.wan_list} onChange={(e) => set("wan_list", e.target.value)} />
          </Field>
        </div>
      )}

      {o.mode === "wan" && (
        <SwitchRow
          title="Keep inbound on the ISP address working"
          description="Connections that still arrive on your ISP uplink's own public address (for example while DNS moves to the VPS address) get their replies sent back out that uplink. Adds a routing table and connection marks per uplink. Uplinks given as a gateway address are skipped."
        >
          <Switch checked={o.keep_isp_inbound} onCheckedChange={(v) => set("keep_isp_inbound", v)} />
        </SwitchRow>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        {peer.public_ipv4_resolved && o.mode !== "site" && (
          <Field
            label="DMZ host (optional)"
            hint={`Forward every port of ${peer.public_ipv4_resolved} to one LAN host. Otherwise add dst-nat rules with in-interface=${o.iface}; connections arrive addressed to ${peer.address}.`}
          >
            <Input
              className="font-mono"
              value={o.dmz_host}
              onChange={(e) => set("dmz_host", e.target.value)}
              placeholder="192.168.88.10"
            />
          </Field>
        )}
        {hasV6 && o.mode !== "wan" && o.mode !== "site" && (
          <SwitchRow
            title="Allow inbound IPv6 to the LAN"
            description="Fully transparent: every LAN device with a public IPv6 address is reachable from the internet. Leave off to rely on the router's firewall."
          >
            <Switch checked={o.ipv6_inbound} onCheckedChange={(v) => set("ipv6_inbound", v)} />
          </SwitchRow>
        )}
      </div>

      {err && (
        <Alert variant="destructive">
          <AlertDescription>{err}</AlertDescription>
        </Alert>
      )}

      {out && !err && (
        <>
          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-2 text-sm font-medium">
                RouterOS 7 script
                <Updated count={fresh} />
              </span>
              <div className="flex gap-2">
                <CopyButton size="sm" variant="outline" text={out.script} onCopied={onTaken} />
                <Button
                  size="sm"
                  onClick={() => {
                    download(file, out.script)
                    onTaken()
                  }}
                >
                  <DownloadIcon /> Download
                </Button>
              </div>
            </div>
            <CodeBlock text={out.script} label="RouterOS script" className="max-h-72" />
          </div>

          <div className="grid gap-2">
            <span className="text-sm font-medium">Then, on the router</span>
            <ol className="grid gap-2 text-xs text-muted-foreground">
              <Step n={1}>
                Back up first: <Cmd>/export file=before-wgdash</Cmd>
              </Step>
              <Step n={2}>
                Upload <Cmd>{file}</Cmd> in Winbox → Files and run <Cmd>/import file-name={file}</Cmd>, or paste it into
                a New Terminal.
              </Step>
              <Step n={3}>
                Check the handshake: <Cmd>/interface wireguard peers print detail where interface={o.iface}</Cmd>, or
                watch the status on the Peers page.
              </Step>
              {o.mode === "site" ? (
                <Step n={4}>
                  From a device in this LAN, ping a device in another site's LAN, and the other way round. If one
                  direction fails, check that site's own firewall and that the LAN subnets don't overlap.
                </Step>
              ) : (
                <Step n={4}>
                  Test from outside, e.g. <Cmd>curl -6 https://ifconfig.co</Cmd> on a LAN host shows the public prefix
                  {o.mode !== "inbound" && (
                    <>
                      , and <Cmd>curl -4 https://ifconfig.co</Cmd> shows {peer.public_ipv4_resolved || "the VPS IP"}
                    </>
                  )}
                  .
                </Step>
              )}
            </ol>
          </div>

          <UndoScript script={out.removal} file={`wgdash-${o.iface}-remove.rsc`} />

          <Alert>
            <ShieldAlertIcon />
            {o.mode === "site" ? (
              <>
                <AlertTitle>What this changes on the router</AlertTitle>
                <AlertDescription>
                  <p>
                    It adds the interface {o.iface}, routes to the other sites' networks, one NAT rule that keeps
                    traffic between the sites from being translated, and three firewall rules that let the sites talk
                    and ping the router. Your internet connection, default route and existing rules are not modified.
                    Everything is tagged <code className="font-mono">wgdash {o.iface}</code>, and the undo script
                    removes it.
                  </p>
                  <p>Every site needs its own LAN subnet: two sites using the same range cannot be bridged.</p>
                </AlertDescription>
              </>
            ) : o.mode === "wan" ? (
              <>
                <AlertTitle>What this changes on the router</AlertTitle>
                <AlertDescription>
                  <p>
                    It adds the interface {o.iface}, puts it in the {o.wan_list} list, adds two routes that send
                    internet traffic through it, a route that keeps the tunnel itself on {o.isp_iface}, and one
                    masquerade rule at the top of the NAT table. Your existing default route, firewall rules and other
                    connections are not modified. Everything is tagged{" "}
                    <code className="font-mono">wgdash {o.iface}</code>, and the undo script puts the router back on the
                    ISP uplink.
                  </p>
                  <p>
                    Port forwards that match your ISP's public address do not apply to the tunnel: the script creates
                    the address list <code className="font-mono">wgdash-{o.iface}-public</code> to use in their place.
                    If the tunnel goes down, the router does not fall back to the ISP by itself.
                  </p>
                </AlertDescription>
              </>
            ) : (
              <>
                <AlertTitle>Doesn't touch your existing setup</AlertTitle>
                <AlertDescription>
                  <p>
                    It adds a new interface, its own routing table and rules, and firewall rules for {o.iface} only.
                    Everything is tagged <code className="font-mono">wgdash {o.iface}</code>, and re-running the script
                    replaces its own earlier objects. Check that {networkCidr ?? "the VPN subnet"} and the public prefix
                    don't overlap subnets your other private connections already use.
                  </p>
                </AlertDescription>
              </>
            )}
          </Alert>
        </>
      )}
    </div>
  )
}
