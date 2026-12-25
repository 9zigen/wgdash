import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { KeyRoundIcon, ShieldCheckIcon } from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { api, ApiError, queryClient } from "@/lib/api"
import { passkeysSupported, signInWithPasskey } from "@/lib/webauthn"

export function LoginPage() {
  const [pw, setPw] = React.useState("")
  const [code, setCode] = React.useState("")
  const [needCode, setNeedCode] = React.useState(false)
  const [err, setErr] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const codeRef = React.useRef<HTMLInputElement>(null)

  const methods = useQuery({
    queryKey: ["login-methods"],
    queryFn: () => api<{ password: boolean; passkey: boolean }>("GET", "/api/login/methods"),
    retry: false,
  })
  const passwordOn = methods.data?.password ?? true
  const passkeyOn = !!methods.data?.passkey && passkeysSupported()

  const run = async (fn: () => Promise<unknown>) => {
    setErr("")
    setBusy(true)
    try {
      await fn()
      await queryClient.invalidateQueries()
    } catch (e) {
      if (e instanceof ApiError && e.data.need_code) {
        // the password was right; a wrong code keeps the field, an absent one just reveals it
        if (needCode) setErr(e.message)
        setNeedCode(true)
        setCode("")
        requestAnimationFrame(() => codeRef.current?.focus())
      } else setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-svh items-center justify-center p-4">
      <Card tone="sky" className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-xl">
            <ShieldCheckIcon className="size-5" /> wgdash
          </CardTitle>
          <CardDescription>Sign in to manage your WireGuard server.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {passwordOn && (
            <form
              className="grid gap-4"
              onSubmit={(e) => {
                e.preventDefault()
                void run(() => api("POST", "/api/login", needCode ? { password: pw, code } : { password: pw }))
              }}
            >
              <div className="grid gap-2">
                <Label htmlFor="pw">Admin password</Label>
                <Input
                  id="pw"
                  type="password"
                  autoComplete="current-password"
                  autoFocus
                  value={pw}
                  onChange={(e) => {
                    setPw(e.target.value)
                    setNeedCode(false)
                  }}
                />
              </div>
              {needCode && (
                <div className="grid gap-2">
                  <Label htmlFor="code">Authenticator code</Label>
                  <Input
                    id="code"
                    ref={codeRef}
                    className="font-mono tracking-widest"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="123456"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                  <p className="text-sm text-muted-foreground">
                    The 6-digit code from your authenticator app. No phone? Enter one of your recovery codes instead.
                  </p>
                </div>
              )}
              <Button type="submit" className="w-full" disabled={busy || !pw || (needCode && !code.trim())}>
                {needCode ? "Verify and sign in" : "Sign in"}
              </Button>
            </form>
          )}
          {passkeyOn && (
            <Button
              type="button"
              variant={passwordOn ? "outline" : "default"}
              className="w-full"
              disabled={busy}
              onClick={() => void run(signInWithPasskey)}
            >
              <KeyRoundIcon /> Sign in with a passkey
            </Button>
          )}
          {!passwordOn && !passkeyOn && (
            <Alert variant="warning">
              <AlertDescription>
                Password sign-in is turned off and no passkey can be used from this address. Open the dashboard on the
                address the passkey was created for, or run <span className="font-mono">wgdash reset-login</span> on the
                VPS.
              </AlertDescription>
            </Alert>
          )}
          {err && (
            <Alert variant="destructive">
              <AlertDescription>{err}</AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
