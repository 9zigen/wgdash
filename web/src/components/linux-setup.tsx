import * as React from "react"
import { DownloadIcon, TriangleAlertIcon } from "lucide-react"

import { Field, SwitchRow } from "@/components/field"
import { Cmd, CommandLine, download, Step, UndoScript, Updated, ViewScript } from "@/components/setup-parts"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { CopyButton } from "@/components/ui/copy-button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { api, useStatus, type Peer } from "@/lib/api"
import { cn } from "@/lib/utils"

type Options = { iface: string; dns: boolean }

/** How someone signs in to the machine. Proxmox and many servers have root and no sudo. */
type Login = "root" | "sudo"
const LOGIN_KEY = "wgdash-linux-login"
// the chosen one is filled, like the filters on the Activity page
const LOGIN_OPTION =
  "flex-none px-3 data-[state=on]:bg-foreground data-[state=on]:text-background dark:data-[state=on]:bg-foreground data-[state=on]:hover:bg-foreground/90 data-[state=on]:hover:text-background"
function loadLogin(): Login {
  try {
    return localStorage.getItem(LOGIN_KEY) === "sudo" ? "sudo" : "root"
  } catch {
    return "root"
  }
}

/** What was chosen for this peer last time, so running the script again updates the same tunnel. */
function loadOptions(key: string, peer: Peer): Options {
  // a laptop that sends everything through the VPN wants its DNS too; a server or gateway keeps its own
  const serves = peer.routed_subnets.length > 0 || peer.public_prefixes.length > 0 || !!peer.public_ipv4
  const o: Options = { iface: "wg-vps", dns: peer.effective_routing === "full" && !serves }
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}")
    if (typeof saved?.iface === "string") o.iface = saved.iface
    if (typeof saved?.dns === "boolean") o.dns = saved.dns
  } catch {
    // unreadable: start from the defaults
  }
  return o
}

/** The names the server accepts: they become a file name and an interface name. */
const IFACE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/

export function LinuxSetup({
  peer,
  onTaken,
}: {
  peer: Peer
  /** the script was copied or downloaded, so it will run soon */
  onTaken: () => void
}) {
  const storeKey = `wgdash-linux-${peer.id}`
  const [o, setO] = React.useState(() => loadOptions(storeKey, peer))
  // the scripts, with the options they were made for: right after a change they are still the old ones
  const [out, setOut] = React.useState<{ script: string; removal: string; o: Options; iface: string } | null>(null)
  const [fresh, setFresh] = React.useState(0)
  const [err, setErr] = React.useState("")
  const [login, setLogin] = React.useState(loadLogin)
  // Whether this is an update, as it was when the tab opened: the steps should not change under
  // someone's eyes when a new machine connects.
  const { data: status } = useStatus(true)
  const [update, setUpdate] = React.useState<boolean | null>(null)
  if (status && update === null) setUpdate(!!status.peers[peer.public_key]?.handshake || !!status.seen?.[peer.id])

  const iface = o.iface.trim() || "wg-vps"
  const badName = !IFACE.test(iface)

  React.useEffect(() => {
    if (badName) return
    let current = true
    const t = setTimeout(() => {
      api<{ script: string; removal: string }>("POST", `/api/peers/${peer.id}/linux`, o).then(
        (r) => {
          if (!current) return
          setOut((prev) => {
            if (prev && prev.script !== r.script) setFresh((n) => n + 1)
            return { ...r, o, iface }
          })
          setErr("")
          try {
            localStorage.setItem(storeKey, JSON.stringify(o))
          } catch {
            // private mode or a full store: the options just aren't remembered
          }
        },
        (e) => {
          if (!current) return
          // no script is better than one for the previous name
          setOut(null)
          setErr(e.message)
        },
      )
    }, 250)
    return () => {
      current = false
      clearTimeout(t)
    }
  }, [o, badName, iface, peer, storeKey])

  // names follow the script on screen, not a name that is still being typed
  const made = out?.iface ?? iface
  const file = `wgdash-${made}.sh`
  const allTraffic = peer.client_allowed_ips_effective.some((r) => r === "0.0.0.0/0" || r === "0.0.0.0/1")

  const keyFile = `/etc/wireguard/${made}.key`
  const sudo = login === "sudo" ? "sudo " : ""
  const copyTo = (name: string) => `scp ${name} ${login === "sudo" ? "user" : "root"}@server:`

  const steps = [
    !peer.has_private_key && !update && (
      <>
        Save the device's own private key on the machine: run this, paste the key, then press Enter and Ctrl+D.
        <CommandLine command={`${sudo}sh -c 'umask 077; mkdir -p /etc/wireguard; cat > ${keyFile}'`} />
      </>
    ),
    <>
      Download the {update && "new "}script and copy it to the machine. For a server, run this in your downloads folder,
      with {login === "sudo" && "your user name and "}the server's address:
      <CommandLine command={copyTo(file)} />
    </>,
    <>
      Run it on the machine:
      <CommandLine command={`${sudo}sh ${file}`} />
    </>,
    <>
      {update ? (
        <>
          Wait until it says <Cmd>Connected</Cmd> there. The status at the top of this window can't tell the old config
          from the new one.
        </>
      ) : (
        <>
          Wait until it says <Cmd>Connected</Cmd>. The status at the top of this window changes too.
        </>
      )}
      {peer.has_private_key &&
        " Then delete the file on the machine and in your downloads, because the private key is in it."}
    </>,
    !update && <>After changing this peer in wgdash, run the new script again. It updates the same tunnel.</>,
  ].filter(Boolean)

  return (
    <div className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-[14rem_minmax(0,1fr)]">
        <Field label="Interface name" hint={badName ? undefined : "Also names the config file."}>
          <Input
            className="font-mono"
            value={o.iface}
            maxLength={15}
            placeholder="wg-vps"
            spellCheck={false}
            autoCapitalize="none"
            aria-invalid={badName || undefined}
            aria-describedby={badName ? "linux-iface-err" : undefined}
            onChange={(e) => setO((x) => ({ ...x, iface: e.target.value }))}
          />
          {badName && (
            <p id="linux-iface-err" role="alert" className="text-xs leading-relaxed text-destructive-text">
              No spaces: use letters, digits, dots, dashes or underscores, and start with a letter or digit.
            </p>
          )}
        </Field>
        <SwitchRow
          title="Use the VPN's DNS"
          description="For a laptop or desktop. Keep it off on a server, a gateway or Proxmox, which have their own DNS."
        >
          <Switch checked={o.dns} onCheckedChange={(dns) => setO((x) => ({ ...x, dns }))} />
        </SwitchRow>
      </div>

      {allTraffic && (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertDescription>
            <p>
              This peer sends all its traffic through the VPN. On a remote server, that cuts off SSH to the address it
              has now.{" "}
              {peer.public_ipv4 ? (
                <>
                  Its public IPv4 needs this, so connect to <Cmd>{peer.address}</Cmd> through the VPN from then on.
                </>
              ) : (
                <>
                  Choose Split tunnel in the peer's settings first, or connect to <Cmd>{peer.address}</Cmd> through the
                  VPN from then on.
                </>
              )}
            </p>
          </AlertDescription>
        </Alert>
      )}

      {err && (
        <Alert variant="destructive">
          <AlertDescription>{err}</AlertDescription>
        </Alert>
      )}

      {out && (
        // the last script stays in view while the name is wrong, but can't be used
        <div className={cn("grid gap-4", badName && "opacity-50")} inert={badName}>
          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-2 text-sm font-medium">
                Setup script <Updated count={fresh} />
              </span>
              <div className="flex gap-2">
                <CopyButton size="sm" variant="outline" text={out.script} disabled={out.o !== o} onCopied={onTaken} />
                <Button
                  size="sm"
                  disabled={out.o !== o}
                  onClick={() => {
                    download(file, out.script)
                    onTaken()
                  }}
                >
                  <DownloadIcon /> Download
                </Button>
              </div>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {peer.has_private_key && "Contains this peer's private key, so don't share it. "}
              It installs WireGuard if needed, writes <Cmd>/etc/wireguard/{made}.conf</Cmd> and starts the tunnel, now
              and at every boot. If an update doesn't start or can't reach the VPS, the old config comes back.
            </p>
          </div>

          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium">
                {update ? "Update the Linux machine" : "Set up the Linux machine"}
              </span>
              <span className="flex items-center gap-2 text-xs text-muted-foreground">
                <span id="linux-login">Sign in as</span>
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  aria-labelledby="linux-login"
                  value={login}
                  onValueChange={(v) => {
                    if (!v) return
                    setLogin(v as Login)
                    try {
                      localStorage.setItem(LOGIN_KEY, v)
                    } catch {
                      // private mode or a full store: the choice just isn't remembered
                    }
                  }}
                >
                  <ToggleGroupItem value="root" className={LOGIN_OPTION}>
                    root
                  </ToggleGroupItem>
                  <ToggleGroupItem value="sudo" className={LOGIN_OPTION}>
                    User with sudo
                  </ToggleGroupItem>
                </ToggleGroup>
              </span>
            </div>
            <ol className="grid gap-3 text-xs text-muted-foreground">
              {steps.map((step, i) => (
                <Step key={i} n={i + 1}>
                  {step}
                </Step>
              ))}
            </ol>
            <p className="text-xs leading-relaxed text-muted-foreground">
              You can also copy the script and paste it into a root shell
              {peer.has_private_key ? ", but the shell's history then keeps the private key." : "."}
            </p>
          </div>

          <ViewScript script={out.script} />
          <UndoScript script={out.removal} file={`wgdash-${made}-remove.sh`}>
            Copy it to the machine and run it there. The WireGuard package stays installed, and so does a config you had
            there before.
            <CommandLine command={copyTo(`wgdash-${made}-remove.sh`)} />
            <CommandLine command={`${sudo}sh wgdash-${made}-remove.sh`} />
          </UndoScript>
        </div>
      )}
    </div>
  )
}
