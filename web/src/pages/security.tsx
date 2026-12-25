import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { CheckIcon, KeyRoundIcon, LogOutIcon, SmartphoneIcon, Trash2Icon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { useConfirm } from "@/components/confirm"
import { Field, SwitchRow } from "@/components/field"
import { usePasswordPrompt } from "@/components/password-prompt"
import { QrCode } from "@/components/qr-code"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CopyButton } from "@/components/ui/copy-button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { api, type AppState, type Security, useApiMutation, useSecurity } from "@/lib/api"
import { toList } from "@/lib/format"
import { passkeysSupported, registerPasskey } from "@/lib/webauthn"

const when = (ts: number) => (ts ? new Date(ts * 1000).toLocaleString() : "never")

/** Runs a change that needs the password again; reports failures as a toast. */
function useProtected() {
  const ask = usePasswordPrompt()
  const qc = useQueryClient()
  return async (
    prompt: { title: string; description?: React.ReactNode; confirm?: string },
    action: (password: string) => Promise<unknown>,
    success?: string,
  ) => {
    const password = await ask(prompt)
    if (!password) return false
    try {
      await action(password)
      if (success) toast.success(success)
      return true
    } catch (e) {
      toast.error((e as Error).message)
      return false
    } finally {
      qc.invalidateQueries({ queryKey: ["security"] })
    }
  }
}

// ----------------------------------------------------------------------------- password

function PasswordCard() {
  const [pw, setPw] = React.useState({ current: "", new: "" })
  const change = useApiMutation(() => api("POST", "/api/password", pw), {
    success: "Password changed",
    onSuccess: () => setPw({ current: "", new: "" }),
  })
  return (
    <Card tone="sky">
      <form
        className="contents"
        onSubmit={(e) => {
          e.preventDefault()
          change.mutate(undefined, { onError: (e) => toast.error(e.message) })
        }}
      >
        <CardHeader>
          <CardTitle>Admin password</CardTitle>
          <CardDescription>Changing it signs out every other session.</CardDescription>
        </CardHeader>
        <CardContent className="grid content-start gap-4 sm:grid-cols-2">
          <Field label="Current password" htmlFor="pw-current" className="content-start">
            <Input
              id="pw-current"
              type="password"
              autoComplete="current-password"
              value={pw.current}
              onChange={(e) => setPw({ ...pw, current: e.target.value })}
            />
          </Field>
          <Field label="New password" htmlFor="pw-new" hint="At least 8 characters." className="content-start">
            <Input
              id="pw-new"
              type="password"
              autoComplete="new-password"
              minLength={8}
              value={pw.new}
              onChange={(e) => setPw({ ...pw, new: e.target.value })}
            />
          </Field>
        </CardContent>
        <CardFooter className="justify-end">
          <Button type="submit" disabled={change.isPending || !pw.current || !pw.new}>
            Change password
          </Button>
        </CardFooter>
      </form>
    </Card>
  )
}

// ----------------------------------------------------------------------------- two-factor codes

function RecoveryCodesDialog({ codes, onClose }: { codes: string[] | null; onClose: () => void }) {
  return (
    <Dialog open={!!codes} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Save your recovery codes</DialogTitle>
          <DialogDescription>
            Each code signs you in once when you don't have your phone. They are shown only now – keep them somewhere
            other than this device.
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-lg bg-sunk p-4 font-mono text-sm">
          {codes?.map((c) => (
            <span key={c}>{c}</span>
          ))}
        </div>
        <DialogFooter>
          <CopyButton variant="outline" label="Copy all" text={() => codes?.join("\n")} />
          <Button onClick={onClose}>I saved them</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function TwoFactorCard({ sec }: { sec: Security }) {
  const protect = useProtected()
  const qc = useQueryClient()
  const [setup, setSetup] = React.useState<{ secret: string; uri: string } | null>(null)
  const [code, setCode] = React.useState("")
  const [err, setErr] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [codes, setCodes] = React.useState<string[] | null>(null)

  const start = () =>
    protect({ title: "Turn on two-factor codes", confirm: "Continue" }, async (password) => {
      setSetup(await api("POST", "/api/2fa/setup", { password }))
      setCode("")
      setErr("")
    })

  const enable = async () => {
    setErr("")
    setBusy(true)
    try {
      const r = await api<{ recovery_codes: string[] }>("POST", "/api/2fa/enable", { code })
      setSetup(null)
      setCodes(r.recovery_codes)
      qc.invalidateQueries({ queryKey: ["security"] })
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card tone="mint">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <SmartphoneIcon className="size-4" /> Two-factor codes
          <Badge variant={sec.totp_enabled ? "success" : "outline"} className="ml-auto">
            {sec.totp_enabled ? "On" : "Off"}
          </Badge>
        </CardTitle>
        <CardDescription>
          {sec.totp_enabled
            ? "Signing in with the password also needs a 6-digit code from your authenticator app."
            : "Ask for a 6-digit code from an authenticator app (Aegis, 1Password, Google Authenticator, …) after the password."}
        </CardDescription>
      </CardHeader>
      {sec.totp_enabled && (
        <CardContent className="text-sm">
          {sec.recovery_left > 0 ? (
            <p className="text-muted-foreground">
              {sec.recovery_left} recovery {sec.recovery_left === 1 ? "code" : "codes"} left.
            </p>
          ) : (
            <p className="text-warning-text">
              No recovery codes left. Without your phone the only way back in is{" "}
              <span className="font-mono">wgdash reset-login</span> on the VPS – create new codes.
            </p>
          )}
        </CardContent>
      )}
      <CardFooter className="justify-end gap-2">
        {sec.totp_enabled ? (
          <>
            <Button
              variant="outline"
              onClick={() =>
                protect(
                  {
                    title: "Create new recovery codes",
                    description: "The old recovery codes stop working. Enter your admin password to continue.",
                    confirm: "Create codes",
                  },
                  async (password) => {
                    const r = await api<{ recovery_codes: string[] }>("POST", "/api/2fa/recovery", { password })
                    setCodes(r.recovery_codes)
                  },
                )
              }
            >
              New recovery codes
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                protect(
                  {
                    title: "Turn off two-factor codes",
                    description: "The password alone will be enough to sign in. Enter it to confirm.",
                    confirm: "Turn off",
                  },
                  (password) => api("POST", "/api/2fa/disable", { password }),
                  "Two-factor codes are off",
                )
              }
            >
              Turn off
            </Button>
          </>
        ) : (
          <Button onClick={start}>Turn on</Button>
        )}
      </CardFooter>

      <Dialog open={!!setup} onOpenChange={(o) => !o && setSetup(null)}>
        <DialogContent className="sm:max-w-md">
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              void enable()
            }}
          >
            <DialogHeader>
              <DialogTitle>Scan with your authenticator app</DialogTitle>
              <DialogDescription>
                Then enter the code the app shows. Two-factor codes turn on only once a code has matched.
              </DialogDescription>
            </DialogHeader>
            {setup && (
              <>
                <div className="mx-auto rounded-xl bg-white p-3">
                  <QrCode value={setup.uri} />
                </div>
                <div className="grid justify-items-center gap-1 text-xs text-muted-foreground">
                  Can't scan? Enter this key in the app instead:
                  <span className="flex items-center gap-1">
                    <code className="font-mono text-sm text-foreground">
                      {setup.secret.replace(/(.{4})/g, "$1 ").trim()}
                    </code>
                    <CopyButton variant="ghost" size="icon-sm" aria-label="Copy the setup key" text={setup.secret} />
                  </span>
                </div>
              </>
            )}
            <Field label="Code from the app" htmlFor="totp-code">
              <Input
                id="totp-code"
                className="font-mono tracking-widest"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="123456"
                autoFocus
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </Field>
            {err && (
              <Alert variant="destructive">
                <AlertDescription>{err}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setSetup(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy || code.trim().length < 6}>
                Turn on
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <RecoveryCodesDialog codes={codes} onClose={() => setCodes(null)} />
    </Card>
  )
}

// ----------------------------------------------------------------------------- passkeys

function PasskeysCard({ sec }: { sec: Security }) {
  const protect = useProtected()
  const [name, setName] = React.useState("")
  const supported = passkeysSupported() && !sec.passkey_error
  const usable = sec.passkeys.filter((p) => p.usable).length

  return (
    <Card tone="peach">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRoundIcon className="size-4" /> Passkeys
        </CardTitle>
        <CardDescription>
          Sign in with your fingerprint, face or a security key instead of the password. A passkey cannot be phished and
          already counts as two factors.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {sec.passkeys.length > 0 && (
          <ul className="grid divide-y divide-foreground/[0.07] rounded-xl bg-raised text-sm">
            {sec.passkeys.map((p) => (
              <li key={p.id} className="flex items-center gap-3 px-3 py-2">
                <div className="grid min-w-0 flex-1 gap-0.5">
                  <span className="truncate font-medium">{p.name}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    for <span className="font-mono">{p.rp_id}</span> · added {when(p.created)} · last used{" "}
                    {when(p.last_used)}
                    {!p.usable && " · not usable from this address"}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove passkey ${p.name}`}
                  onClick={() =>
                    protect(
                      {
                        title: `Remove passkey “${p.name}”`,
                        description: "It will no longer sign you in. Enter your admin password to confirm.",
                        confirm: "Remove",
                      },
                      (password) => api("POST", `/api/passkeys/${encodeURIComponent(p.id)}/delete`, { password }),
                      "Passkey removed",
                    )
                  }
                >
                  <Trash2Icon />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {supported ? (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              void protect(
                {
                  title: "Add a passkey",
                  description: (
                    <>
                      It will work when you open the dashboard at{" "}
                      <span className="font-mono text-foreground">{sec.passkey_host}</span>. Enter your admin password,
                      then follow your browser's prompt.
                    </>
                  ),
                  confirm: "Continue",
                },
                (password) => registerPasskey(password, name.trim() || "Passkey"),
                "Passkey added",
              ).then((ok) => ok && setName(""))
            }}
          >
            <Field label="Name for the new passkey" htmlFor="passkey-name" className="min-w-48 flex-1">
              <Input
                id="passkey-name"
                value={name}
                maxLength={64}
                onChange={(e) => setName(e.target.value)}
                placeholder="MacBook Touch ID"
              />
            </Field>
            <Button type="submit" variant="outline">
              Add a passkey
            </Button>
          </form>
        ) : (
          <p className="text-sm leading-relaxed text-muted-foreground">
            {sec.passkey_error ||
              "Browsers only allow passkeys on HTTPS pages. Open the dashboard over HTTPS (or through http://localhost with an SSH tunnel) to add one."}
          </p>
        )}
        <SwitchRow
          title="Allow signing in with the password"
          description={
            usable > 0
              ? "Turn off to make a passkey the only way in. If you lose every passkey, `wgdash reset-login` on the VPS restores password sign-in."
              : "Can be turned off once a passkey for this address exists."
          }
        >
          <Switch
            checked={sec.password_login}
            disabled={sec.password_login && usable === 0}
            onCheckedChange={(enabled) =>
              protect(
                {
                  title: enabled ? "Allow password sign-in" : "Turn off password sign-in",
                  description: enabled
                    ? "Enter your admin password to confirm."
                    : "Only a passkey will sign you in. Enter your admin password to confirm.",
                  confirm: enabled ? "Allow" : "Turn off",
                },
                (password) => api("POST", "/api/password-login", { password, enabled }),
              )
            }
          />
        </SwitchRow>
      </CardContent>
    </Card>
  )
}

// ----------------------------------------------------------------------------- reachability

const ACCESS_HELP = {
  local:
    "Only on the address wgdash was started with (127.0.0.1 by default). Reach it through an SSH tunnel or a reverse proxy.",
  vpn: "Also on the VPN server addresses, so connected peers can open it. The firewall drops everything that does not come through a tunnel.",
  public:
    "Also on port 443 of every address of the VPS, over HTTPS. Turn on two-factor codes or use a passkey before choosing this.",
} as const

function AccessCard({ state, sec }: { state: AppState; sec: Security }) {
  const confirm = useConfirm()
  const [access, setAccess] = React.useState(state.settings.dashboard_access)
  const [allow, setAllow] = React.useState(state.settings.access_allow.join(", "))
  const save = useApiMutation(
    () => api("PUT", "/api/settings", { dashboard_access: access, access_allow: toList(allow) }),
    { success: "Access settings saved" },
  )
  const port = state.settings.dashboard_port
  const scheme = sec.tls === "self" ? "https" : "http"
  const vpnUrls = state.networks.map((n) => `${scheme}://${n.server_ip}${port ? `:${port}` : ""}`)
  const dirty =
    access !== state.settings.dashboard_access || toList(allow).join() !== state.settings.access_allow.join()

  const submit = async () => {
    if (access === "public" && state.settings.dashboard_access !== "public") {
      const weak = !sec.totp_enabled && sec.passkeys.length === 0
      const ok = await confirm({
        title: "Make the dashboard reachable from the internet?",
        description: (
          <span className="grid gap-2">
            <span>Anyone will be able to reach the sign-in page on port 443 of this VPS.</span>
            {weak && (
              <span className="text-warning-text">
                Only the password protects it right now: two-factor codes are off and no passkey is registered.
              </span>
            )}
          </span>
        ),
        confirm: "Make it public",
      })
      if (!ok) return
    }
    save.mutate(undefined, { onError: (e) => toast.error(e.message) })
  }

  return (
    <Card tone="sand">
      <form
        className="contents"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <CardHeader>
          <CardTitle>Where the dashboard is reachable</CardTitle>
          <CardDescription>
            You are connected from <span className="font-mono text-foreground">{sec.client_ip}</span>
            {sec.secure ? " over HTTPS." : " over plain HTTP."}
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <div className="grid gap-2">
            <ToggleGroup
              type="single"
              variant="outline"
              value={access}
              onValueChange={(v) => v && setAccess(v as typeof access)}
              className="w-full"
              aria-label="Where the dashboard listens"
            >
              <ToggleGroupItem value="local">This server only</ToggleGroupItem>
              <ToggleGroupItem value="vpn">VPN peers</ToggleGroupItem>
              <ToggleGroupItem value="public" disabled={!sec.tls}>
                Internet
              </ToggleGroupItem>
            </ToggleGroup>
            <p className="text-sm text-muted-foreground">
              {ACCESS_HELP[access]}
              {access === "vpn" && (
                <>
                  {" "}
                  Address: <span className="font-mono text-foreground">{vpnUrls.join(", ")}</span>.
                </>
              )}
              {!sec.tls && (
                <>
                  {" "}
                  “Internet” needs built-in HTTPS: set <span className="font-mono">WGDASH_TLS=auto</span> in{" "}
                  <span className="font-mono">/etc/default/wgdash</span> and restart wgdash.
                </>
              )}
            </p>
          </div>
          <Field
            label="Only allow these networks"
            htmlFor="access-allow"
            hint={
              <>
                Empty allows any address. Requests from elsewhere are refused before the sign-in page. This server
                itself (SSH tunnel) always gets through, and a list that excludes your own address is rejected.
                {sec.via_proxy
                  ? " Client addresses are taken from your reverse proxy."
                  : " Behind a reverse proxy, set WGDASH_TRUSTED_PROXIES so real client addresses are known."}
              </>
            }
          >
            <Input
              id="access-allow"
              className="font-mono"
              value={allow}
              onChange={(e) => setAllow(e.target.value)}
              placeholder={`e.g. ${state.networks.map((n) => n.cidr).join(", ")}`}
            />
          </Field>
        </CardContent>
        <CardFooter className="justify-end">
          <Button type="submit" disabled={save.isPending || !dirty}>
            Save
          </Button>
        </CardFooter>
      </form>
    </Card>
  )
}

// ----------------------------------------------------------------------------- activity

function ActivityCard({ sec }: { sec: Security }) {
  const confirm = useConfirm()
  const revoke = useApiMutation(() => api("POST", "/api/sessions/revoke"), {
    success: "Every other session was signed out",
  })
  return (
    <Card tone="stone" className="gap-0 pb-0">
      <CardHeader className="flex flex-row items-start gap-4 pb-4">
        <div className="grid flex-1 gap-1">
          <CardTitle>Sign-in activity</CardTitle>
          <CardDescription>Attempts to sign in, newest first. The last 100 are kept.</CardDescription>
        </div>
        <Button
          variant="outline"
          disabled={revoke.isPending}
          onClick={async () => {
            if (
              await confirm({
                title: "Sign out everywhere else?",
                description:
                  "Every other browser signed in to this dashboard has to sign in again. This one stays signed in.",
                confirm: "Sign out the others",
              })
            )
              revoke.mutate(undefined, { onError: (e) => toast.error(e.message) })
          }}
        >
          <LogOutIcon /> Sign out everywhere else
        </Button>
      </CardHeader>
      <CardContent className="px-0 sm:px-0">
        {sec.signins.length === 0 ? (
          <p className="px-6 py-8 text-center text-sm text-muted-foreground">Nothing recorded yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-6">When</TableHead>
                <TableHead>From</TableHead>
                <TableHead>How</TableHead>
                <TableHead className="pr-6">Result</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sec.signins.map((e, i) => (
                <TableRow key={i}>
                  <TableCell className="pl-6 whitespace-nowrap tabular-nums">{when(e.at)}</TableCell>
                  <TableCell className="font-mono text-xs">{e.ip}</TableCell>
                  <TableCell>{e.method}</TableCell>
                  <TableCell className="pr-6">
                    {e.ok ? (
                      <span className="inline-flex items-center gap-1.5 text-success-text">
                        <CheckIcon className="size-4" /> Signed in{e.detail && ` (${e.detail})`}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-destructive-text">
                        <XIcon className="size-4" /> Refused: {e.detail}
                        {e.count > 1 && ` (${e.count} times)`}
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  )
}

// ----------------------------------------------------------------------------- page

export function SecurityPage({ state }: { state: AppState }) {
  const security = useSecurity()
  if (security.error)
    return (
      <Alert variant="destructive">
        <AlertDescription>Could not load the security settings: {security.error.message}</AlertDescription>
      </Alert>
    )
  if (!security.data) return <p className="text-sm text-muted-foreground">Loading security settings…</p>
  const sec = security.data
  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <div className="grid gap-6">
        <PasswordCard />
        <TwoFactorCard sec={sec} />
        <PasskeysCard sec={sec} />
      </div>
      <AccessCard
        key={`${state.settings.dashboard_access}|${state.settings.access_allow.join()}`}
        state={state}
        sec={sec}
      />
      <div className="lg:col-span-2">
        <ActivityCard sec={sec} />
      </div>
    </div>
  )
}
