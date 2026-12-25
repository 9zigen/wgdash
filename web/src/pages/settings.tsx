import * as React from "react"
import { toast } from "sonner"

import { GlobeIcon } from "lucide-react"

import { BackupCard } from "@/components/backup-card"
import { useConfirm } from "@/components/confirm"
import { Field } from "@/components/field"
import { UpdateCard } from "@/components/update-notice"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { api, type AppState, useApiMutation } from "@/lib/api"
import { toList } from "@/lib/format"

/**
 * A card's unsaved edits. Untouched, it follows the server's values (another card's save, a fresh
 * detection); once edited it keeps the user's input until saved or discarded.
 */
function useDraft<T extends Record<string, string>>(server: T) {
  const key = JSON.stringify(server)
  const [draft, setDraft] = React.useState(server)
  const [base, setBase] = React.useState(key)
  const dirty = JSON.stringify(draft) !== base
  if (key !== base && !dirty) {
    setBase(key)
    setDraft(server)
  }
  const set = (k: keyof T, v: string) => setDraft((d) => ({ ...d, [k]: v }))
  const reset = () => {
    setBase(key)
    setDraft(server)
  }
  return { draft, set, dirty, reset }
}

export function SettingsPage({ state }: { state: AppState }) {
  const confirm = useConfirm()
  const server = useDraft({
    endpoint: state.settings.endpoint,
    wan_iface: state.settings.wan_iface,
    default_dns: state.settings.default_dns,
  })
  const ports = useDraft({ keep_ports: state.settings.keep_ports.join(", ") })
  const s = { ...server.draft, ...ports.draft }

  // closing or reloading the page with unsaved settings asks first
  const dirty = server.dirty || ports.dirty
  React.useEffect(() => {
    if (!dirty) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [dirty])

  // each card saves only its own fields
  const saveServer = useApiMutation(() => api("PUT", "/api/settings", server.draft), {
    success: "Server settings saved",
  })
  const savePorts = useApiMutation(() => api("PUT", "/api/settings", { keep_ports: toList(ports.draft.keep_ports) }), {
    success: "Ports saved",
  })
  const submitServer = async () => {
    const old = state.settings.endpoint
    const next = server.draft.endpoint.trim()
    const peers = state.peers.length
    if (old && next !== old && peers > 0) {
      const ok = await confirm({
        title: "Change the public endpoint?",
        description: (
          <>
            Configs already on devices keep connecting to <span className="font-mono text-foreground">{old}</span>. If
            that address stops working, {peers === 1 ? "the peer needs its" : `each of the ${peers} peers needs its`}{" "}
            config downloaded again.
          </>
        ),
        confirm: "Change endpoint",
      })
      if (!ok) return
    }
    saveServer.mutate(undefined, { onError: (e) => toast.error(e.message) })
  }

  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <div className="grid gap-6">
        <Card tone="sky">
          <form
            className="contents"
            onSubmit={(e) => {
              e.preventDefault()
              void submitServer()
            }}
          >
            <CardHeader>
              <CardTitle>Server</CardTitle>
              <CardDescription>Used when generating client configs and NAT rules.</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2">
              <Field label="Public endpoint" hint="Hostname or IP that clients connect to." className="sm:col-span-2">
                <Input
                  value={s.endpoint}
                  onChange={(e) => server.set("endpoint", e.target.value)}
                  placeholder="vpn.example.com"
                />
              </Field>
              <Field
                label="WAN interface"
                hint={`Leave empty to auto-detect (detected: ${state.settings.wan_detected || "none"}).`}
              >
                <Input
                  className="font-mono"
                  value={s.wan_iface}
                  onChange={(e) => server.set("wan_iface", e.target.value)}
                  placeholder="auto"
                />
              </Field>
              <Field label="Default client DNS">
                <Input
                  value={s.default_dns}
                  onChange={(e) => server.set("default_dns", e.target.value)}
                  placeholder="1.1.1.1"
                />
              </Field>
            </CardContent>
            <CardFooter className="justify-end gap-2">
              {server.dirty && (
                <Button type="button" variant="ghost" onClick={server.reset}>
                  Discard
                </Button>
              )}
              <Button type="submit" disabled={!server.dirty || saveServer.isPending}>
                Save
              </Button>
            </CardFooter>
          </form>
        </Card>

        <UpdateCard update={state.update} />
      </div>
      <div className="grid gap-6">
        <Card tone="peach">
          <form
            className="contents"
            onSubmit={(e) => {
              e.preventDefault()
              savePorts.mutate(undefined, { onError: (e) => toast.error(e.message) })
            }}
          >
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <GlobeIcon className="size-4" /> Public addresses
              </CardTitle>
              <CardDescription>
                Addresses on the WAN interface, and which ports stay on the VPS when its IPv4 is forwarded to a peer.
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4">
              <div className="grid gap-2">
                <span className="text-sm font-medium">WAN addresses</span>
                <div className="flex flex-wrap gap-1">
                  {state.settings.wan_addrs.length ? (
                    state.settings.wan_addrs.map((a) => (
                      <Badge key={a} variant="outline" className="font-mono">
                        {a}
                      </Badge>
                    ))
                  ) : (
                    <span className="text-sm text-muted-foreground">none detected</span>
                  )}
                </div>
              </div>
              <div className="grid gap-2">
                <span className="text-sm font-medium">Kept on the VPS</span>
                <div className="flex flex-wrap gap-1">
                  {state.settings.keep_tcp.map((p) => (
                    <Badge key={"t" + p} variant="secondary" className="font-mono">
                      tcp/{p}
                    </Badge>
                  ))}
                  {state.settings.keep_udp.map((p) => (
                    <Badge key={"u" + p} variant="secondary" className="font-mono">
                      udp/{p}
                    </Badge>
                  ))}
                </div>
                <p className="text-sm text-muted-foreground">
                  Detected automatically: every port a service on the VPS listens on publicly (e.g. SSH) and the
                  WireGuard ports. Re-apply after starting new services.
                </p>
              </div>
              <Field
                label="Extra ports to keep"
                hint="For services that aren't listening yet, e.g. tcp/443, udp/5000-5010."
              >
                <Input
                  className="font-mono"
                  value={s.keep_ports}
                  onChange={(e) => ports.set("keep_ports", e.target.value)}
                  placeholder="tcp/443"
                />
              </Field>
            </CardContent>
            <CardFooter className="justify-end gap-2">
              {ports.dirty && (
                <Button type="button" variant="ghost" onClick={ports.reset}>
                  Discard
                </Button>
              )}
              <Button type="submit" disabled={!ports.dirty || savePorts.isPending}>
                Save
              </Button>
            </CardFooter>
          </form>
        </Card>

        <BackupCard />
      </div>
    </div>
  )
}
