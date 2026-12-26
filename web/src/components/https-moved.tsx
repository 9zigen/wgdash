import * as React from "react"
import { CheckIcon, LockIcon, LockOpenIcon, XIcon } from "lucide-react"

import { Field } from "@/components/field"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { CopyButton } from "@/components/ui/copy-button"
import { Input } from "@/components/ui/input"
import { compareFingerprint, type Moved } from "@/lib/moved"

/**
 * The certificate's SHA-256 fingerprint in four rows of eight bytes, so it can be compared with
 * the one in a browser's certificate viewer a row at a time instead of as one 95-character line.
 */
export function Fingerprint({ value }: { value: string }) {
  const bytes = value.split(":")
  const rows = [0, 8, 16, 24].map((i) => bytes.slice(i, i + 8).join(":")).filter(Boolean)
  return (
    <span className="flex flex-wrap items-start gap-x-3 gap-y-2">
      <span className="grid font-mono text-xs leading-relaxed text-foreground" role="img" aria-label={value}>
        {rows.map((row) => (
          <span key={row} aria-hidden>
            {row}
          </span>
        ))}
      </span>
      <CopyButton text={value} variant="outline" size="sm" />
    </span>
  )
}

/**
 * Comparing 64 characters by eye is where people give up and click through the warning. Pasting
 * what the browser shows gives a plain answer instead.
 */
function FingerprintCheck({ expected }: { expected: string }) {
  const [seen, setSeen] = React.useState("")
  const verdict = compareFingerprint(seen, expected)
  return (
    <Field
      label="Or paste the fingerprint the warning shows"
      htmlFor="fp-seen"
      hint={
        <span role="status">
          {verdict === "empty" ? (
            "Any format works: with colons, spaces or neither."
          ) : verdict === "partial" ? (
            "That is not a whole SHA‑256 fingerprint yet: it has 64 characters."
          ) : verdict === "match" ? (
            <span className="flex items-start gap-1.5 font-medium text-success-text">
              <CheckIcon className="mt-0.5 size-4 shrink-0 animate-settle" /> Same certificate. It is safe to accept the
              warning.
            </span>
          ) : (
            <span className="flex items-start gap-1.5 font-medium text-destructive-text">
              <XIcon className="mt-0.5 size-4 shrink-0" /> Not this server's certificate. Do not accept the warning.
            </span>
          )}
        </span>
      }
    >
      <Input
        id="fp-seen"
        className="font-mono text-xs"
        value={seen}
        onChange={(e) => setSeen(e.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
    </Field>
  )
}

export function MovedPage({ moved }: { moved: Moved }) {
  // what the page says follows where it sends you, not the mode: with Let's Encrypt a VPN address
  // goes back to plain HTTP
  const secure = moved.reopen.startsWith("https:")
  const here = moved.reopen + window.location.pathname + window.location.hash
  const title =
    moved.reason === "certificate"
      ? "The certificate was replaced"
      : secure
        ? "HTTPS is on"
        : "This address is on plain HTTP"
  return (
    <main className="mx-auto grid min-h-svh max-w-md content-center p-4 sm:p-8">
      <Card tone="stone">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {secure ? (
              <LockIcon className={moved.reason === "https" ? "size-4 animate-lock" : "size-4"} />
            ) : (
              <LockOpenIcon className="size-4" />
            )}
            <h1>{title}</h1>
          </CardTitle>
          <CardDescription>
            {moved.reason === "certificate"
              ? "The change you just saved is in place. It added an address or a name to the dashboard, so the self-signed certificate was made anew to cover it, and your browser only knows the old one."
              : secure
                ? "This address answers over HTTPS from now on."
                : "This address answers over plain HTTP from now on."}{" "}
            {!moved.signedOut
              ? "Open it again to carry on."
              : secure
                ? "Open it again and sign in: sessions from before HTTPS have ended."
                : "Open it again and sign in there."}
          </CardDescription>
        </CardHeader>
        {moved.fingerprint && (
          <CardContent className="grid gap-4 text-sm">
            <p>
              {moved.warns === "maybe"
                ? "Your browser may warn about the certificate: until the Let's Encrypt certificate is in place, and whenever you open the dashboard by address, the self-signed one answers."
                : "Your browser will warn about the certificate once."}{" "}
              Before you accept a warning, open the certificate details in it and compare the SHA‑256 fingerprint with
              this one. This page stays open for that.
            </p>
            <Fingerprint value={moved.fingerprint} />
            <FingerprintCheck expected={moved.fingerprint} />
          </CardContent>
        )}
        <CardFooter className="justify-end">
          <Button asChild>
            {moved.fingerprint ? (
              // in a new tab: the fingerprint has to stay in view next to the browser's warning
              <a href={here} target="_blank" rel="noreferrer">
                Open {moved.reopen} in a new tab
              </a>
            ) : (
              <a href={here}>Open {moved.reopen}</a>
            )}
          </Button>
        </CardFooter>
      </Card>
    </main>
  )
}
