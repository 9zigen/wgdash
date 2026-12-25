import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  CircleHelpIcon,
  CopyIcon,
  Loader2Icon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useConfirm } from "@/components/confirm"
import { Field, SwitchRow } from "@/components/field"
import { usePasswordPrompt } from "@/components/password-prompt"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { CodeBlock } from "@/components/ui/code-block"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { api, type HostCheck, type HostInfo, type HostSettings, type MutationResult, useHost } from "@/lib/api"
import { toList } from "@/lib/format"
import { cn } from "@/lib/utils"

type Draft = Omit<HostSettings, "open_ports"> & { open_ports: string }

const toDraft = (s: HostSettings): Draft => ({ ...s, open_ports: s.open_ports.join(", ") })

/** Does a list of ports and ranges ("22", "5000-5010") cover a port? */
function covers(list: string[], port: string) {
  const n = Number(port)
  return list.some((it) => {
    const [lo, hi] = it.split("-").map(Number)
    return n >= lo && n <= (hi ?? lo)
  })
}

/** Listening services ("tcp/80") that a firewall with these extra open ports cuts off. */
function closedBy(info: HostInfo, open: string[]) {
  const extra = (proto: string) => open.filter((p) => p.startsWith(proto + "/")).map((p) => p.slice(4))
  const tcp = [...info.host.always_tcp, ...extra("tcp")]
  const udp = [...info.host.always_udp, ...extra("udp")]
  return info.host.listening.filter((l) => !covers(l.startsWith("tcp/") ? tcp : udp, l.slice(4)))
}

const STATUS = {
  ok: { icon: CheckCircle2Icon, tone: "text-success-text", label: "Good" },
  warn: { icon: TriangleAlertIcon, tone: "text-warning-text", label: "Worth fixing" },
  bad: { icon: CircleAlertIcon, tone: "text-destructive-text", label: "At risk" },
  unknown: { icon: CircleHelpIcon, tone: "text-muted-foreground", label: "Unknown" },
} as const

const ACTION_LABEL = {
  firewall: "Turn the firewall on",
  ssh_guard: "Turn SSH protection on",
  harden: "Turn hardening on",
}

function CheckRow({ check, busy, onAction }: { check: HostCheck; busy: boolean; onAction: (c: HostCheck) => void }) {
  const s = STATUS[check.status]
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 py-4 first:pt-0 last:pb-0">
      <s.icon className={cn("mt-0.5 size-4", s.tone)} aria-hidden />
      <div className="grid gap-1">
        <p className="text-sm font-medium">
          {check.title}
          <span className="sr-only">: {s.label}</span>
        </p>
        <p className="text-sm leading-relaxed text-muted-foreground">{check.detail}</p>
      </div>
      {(check.fix || check.action) && (
        <div className="col-start-2 grid gap-2">
          {check.fix && (
            <div className="grid gap-1.5">
              <span className="text-sm text-muted-foreground">Run on the VPS:</span>
              <div className="flex items-start gap-1.5">
                <CodeBlock text={check.fix} className="flex-1 px-2.5 py-2" />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Copy the command for: ${check.title}`}
                  onClick={() =>
                    navigator.clipboard.writeText(check.fix!).then(() => toast.success("Copied to clipboard"))
                  }
                >
                  <CopyIcon />
                </Button>
              </div>
            </div>
          )}
          {check.action && (
            <div>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => onAction(check)}>
                {ACTION_LABEL[check.action]}
              </Button>
            </div>
          )}
        </div>
      )}
    </li>
  )
}

function PortList({ label, ports, variant }: { label: string; ports: string[]; variant: "secondary" | "warning" }) {
  if (!ports.length) return null
  return (
    <div className="flex flex-wrap items-center gap-1">
      <span className="mr-1 text-sm text-muted-foreground">{label}</span>
      {ports.map((p) => (
        <Badge key={p} variant={variant} className="font-mono">
          {p}
        </Badge>
      ))}
    </div>
  )
}

function HostCards({ info }: { info: HostInfo }) {
  const ask = usePasswordPrompt()
  const confirm = useConfirm()
  const qc = useQueryClient()
  const [d, setD] = React.useState<Draft>(() => toDraft(info.settings))
  const [busy, setBusy] = React.useState(false)
  const saved = toDraft(info.settings)
  const dirty = JSON.stringify(d) !== JSON.stringify(saved)

  const open = toList(d.open_ports.toLowerCase())
  const closed = closedBy(info, open)
  const always = [...info.host.always_tcp.map((p) => "tcp/" + p), ...info.host.always_udp.map((p) => "udp/" + p)]

  // `only` names the settings an Audit action changes: those are applied on top of what is saved,
  // so edits still waiting in the form are neither applied nor lost.
  const save = async (next: Draft, only?: (keyof Draft)[]) => {
    const settings: HostSettings = { ...next, open_ports: toList(next.open_ports.toLowerCase()) }
    const cut = closedBy(info, settings.open_ports)
    if (settings.firewall && !info.settings.firewall) {
      const ok = await confirm({
        title: "Turn the host firewall on?",
        description: (
          <span className="grid gap-2">
            <span>
              New connections to this VPS are dropped unless the port is open. SSH (
              <span className="font-mono text-foreground">{info.host.ssh_ports.join(", ")}</span>), WireGuard and
              connections that are already established keep working.
            </span>
            {cut.length > 0 && (
              <span>
                These services stop being reachable from the internet:{" "}
                <span className="font-mono text-foreground">{cut.join(", ")}</span>.
              </span>
            )}
            <span>
              If something you need gets cut off, run{" "}
              <span className="font-mono text-foreground">sudo wgdash firewall off</span> on the VPS console.
            </span>
          </span>
        ),
        confirm: "Turn the firewall on",
      })
      if (!ok) return
    }
    const password = await ask({ title: "Change host protection", confirm: "Apply" })
    if (!password) return
    setBusy(true)
    try {
      const r = await api<MutationResult & { settings: HostSettings }>("PUT", "/api/host", { password, ...settings })
      if (r.apply_errors?.length)
        toast.warning("Saved, but applying to the host failed", { description: r.apply_errors[0] })
      else toast.success("Host protection updated")
      const applied = toDraft(r.settings)
      setD((prev) => (only ? { ...prev, ...Object.fromEntries(only.map((k) => [k, applied[k]])) } : applied))
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
      qc.invalidateQueries({ queryKey: ["host"] })
      qc.invalidateQueries({ queryKey: ["plan"] })
    }
  }

  const onAction = (c: HostCheck) => {
    if (c.action === "firewall") void save({ ...saved, firewall: true }, ["firewall"])
    if (c.action === "ssh_guard") void save({ ...saved, firewall: true, ssh_guard: true }, ["firewall", "ssh_guard"])
    if (c.action === "harden") void save({ ...saved, harden: true }, ["harden"])
  }

  const counts = { bad: 0, warn: 0 }
  for (const c of info.host.checks) if (c.status === "bad" || c.status === "warn") counts[c.status]++
  const summary =
    counts.bad + counts.warn === 0
      ? "Nothing to fix."
      : [counts.bad && `${counts.bad} at risk`, counts.warn && `${counts.warn} worth fixing`]
          .filter(Boolean)
          .join(", ") + "."

  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <Card>
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault()
            void save(d)
          }}
        >
          <CardHeader>
            <CardTitle>Protection</CardTitle>
            <CardDescription>
              Guards the VPS itself, not the VPN. Forwarding to peers, including a forwarded public IPv4, is not
              affected.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-3">
            <SwitchRow
              title="Host firewall"
              description="Drop every new connection to the VPS except SSH, WireGuard, the dashboard where you made it reachable, ping, and the ports you open below."
            >
              <Switch checked={d.firewall} onCheckedChange={(v) => setD({ ...d, firewall: v })} />
            </SwitchRow>

            {/* settings that only apply with the firewall on: a soft fill, never faded, so the
                explanations stay readable while the controls themselves are disabled */}
            <div className="grid gap-4 rounded-xl bg-sunk p-3">
              {!d.firewall && (
                <p className="text-sm text-muted-foreground">Turn on the host firewall to change these.</p>
              )}
              <div className="grid gap-2">
                <PortList label="Always open" ports={always} variant="secondary" />
                <PortList
                  label={d.firewall ? "Listening, but closed" : "Listening, would be closed"}
                  ports={closed}
                  variant="warning"
                />
              </div>
              <Field
                label="Open ports"
                hint={
                  closed.length > 0 ? (
                    <>
                      Services for the internet, e.g. tcp/80, tcp/443, udp/5000-5010.{" "}
                      <button
                        type="button"
                        className="link"
                        disabled={!d.firewall}
                        onClick={() => setD({ ...d, open_ports: [...open, ...closed].join(", ") })}
                      >
                        Open everything that is listening
                      </button>
                    </>
                  ) : (
                    "Services for the internet, e.g. tcp/80, tcp/443, udp/5000-5010."
                  )
                }
              >
                <Input
                  className="font-mono"
                  disabled={!d.firewall}
                  value={d.open_ports}
                  onChange={(e) => setD({ ...d, open_ports: e.target.value })}
                  placeholder="tcp/443"
                />
              </Field>
              <SwitchRow
                title="Slow down SSH guessing"
                description="An address that opens more than 10 new SSH connections a minute is dropped until it backs off. VPN peers are exempt."
              >
                <Switch
                  checked={d.firewall && d.ssh_guard}
                  disabled={!d.firewall}
                  onCheckedChange={(v) => setD({ ...d, ssh_guard: v })}
                />
              </SwitchRow>
              <SwitchRow
                title="VPN peers may reach every service"
                description="Off: peers reach the open ports only, like the internet does (plus the dashboard when it is served to the VPN)."
              >
                <Switch
                  checked={d.firewall && d.trust_vpn}
                  disabled={!d.firewall}
                  onCheckedChange={(v) => setD({ ...d, trust_vpn: v })}
                />
              </SwitchRow>
            </div>

            <SwitchRow
              title="Kernel network hardening"
              description="Ignore ICMP redirects and source-routed packets, never send redirects, and turn SYN cookies on. Turning it off later takes effect after a restart of the VPS."
            >
              <Switch checked={d.harden} onCheckedChange={(v) => setD({ ...d, harden: v })} />
            </SwitchRow>
          </CardContent>
          <CardFooter className="justify-end gap-3">
            {dirty && <span className="text-sm text-muted-foreground">Not applied yet</span>}
            <Button type="button" variant="outline" disabled={!dirty || busy} onClick={() => setD(saved)}>
              Reset
            </Button>
            <Button type="submit" disabled={!dirty || busy}>
              Apply
            </Button>
          </CardFooter>
        </form>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Audit</CardTitle>
          <CardAction className="-mt-1.5">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Check again"
              onClick={() => qc.invalidateQueries({ queryKey: ["host"] })}
            >
              <RefreshCwIcon />
            </Button>
          </CardAction>
          <CardDescription>
            The usual ways a VPS gets taken over, checked on this machine. {summary} wgdash changes only what the
            switches on this page cover; the rest comes with a command to run yourself.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="divide-y">
            {info.host.checks.map((c) => (
              <CheckRow key={c.id} check={c} busy={busy} onAction={onAction} />
            ))}
          </ul>
        </CardContent>
      </Card>
    </div>
  )
}

export function HostPage() {
  const host = useHost()
  if (host.data) return <HostCards info={host.data} />
  if (host.error)
    return <p className="text-sm text-destructive-text">Could not read the host: {(host.error as Error).message}</p>
  return (
    <p className="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2Icon className="size-4 animate-spin" /> Checking the host…
    </p>
  )
}
