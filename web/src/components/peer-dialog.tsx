import * as React from "react"
import { flushSync } from "react-dom"
import {
  ArrowLeftIcon,
  DownloadIcon,
  GlobeIcon,
  HouseIcon,
  LockIcon,
  SettingsIcon,
  WaypointsIcon,
  type LucideIcon,
} from "lucide-react"
import { toast } from "sonner"

import { useConfirm } from "@/components/confirm"
import { Field, MoreToggle, SwitchRow } from "@/components/field"
import { LanDiagram } from "@/components/peer-diagrams"
import { QrCode } from "@/components/qr-code"
import { LinkPicture, RolePicture } from "@/components/role-picture"
import { RouteMap } from "@/components/route-map"
import { peerState, seenText } from "@/components/peer-status"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CopyButton } from "@/components/ui/copy-button"
import { type CardTone, TONE_CYCLE, toneClass } from "@/components/ui/card"
import { CodeBlock } from "@/components/ui/code-block"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { api, type AppState, type Peer, type Routing, useApiMutation, useStatus } from "@/lib/api"
import { toList } from "@/lib/format"
import { newLanHint, takenBy } from "@/lib/links"
import { defaultNetworkFor, isV6, PEER_TEMPLATES, type PeerTemplate, type PeerTemplateId } from "@/lib/templates"
import { lanClosed, traffic } from "@/lib/peer-traffic"
import { badPrefixes, isInside, isPrefix, isPublic } from "@/lib/prefix"
import { morph } from "@/lib/morph"
import { cn } from "@/lib/utils"

// the setup scripts are only needed when their tab opens
const MikroTikExport = React.lazy(() =>
  import("@/components/mikrotik-export").then((m) => ({ default: m.MikroTikExport })),
)

const LinuxSetup = React.lazy(() => import("@/components/linux-setup").then((m) => ({ default: m.LinuxSetup })))

// ----------------------------------------------------------------------------- context

/**
 * lan: open on the "LAN behind this peer" field, for a peer whose traffic came from an address
 * outside its allowed ones; why says so, and suggest is the network to offer adding.
 */
type LanHint = { why: string; suggest?: string; saved?: string }
type OpenOpts = { peer?: Peer; template?: PeerTemplateId; networkId?: string; lan?: LanHint }
/** note: one line of what to do with the config, for a dialog opened to fix something */
type Ctx = { open: (o?: OpenOpts) => void; showConfig: (peerId: string, note?: string) => void }
const PeerDialogContext = React.createContext<Ctx>({ open: () => {}, showConfig: () => {} })
export const usePeerDialogs = () => React.useContext(PeerDialogContext)

export function PeerDialogProvider({ state, children }: { state: AppState; children: React.ReactNode }) {
  const [editing, setEditing] = React.useState<OpenOpts | null>(null)
  const [conf, setConf] = React.useState<{ id: string; note?: string } | null>(null)
  // these dialogs open from anywhere, not from a Radix trigger, so closing has nothing to return
  // focus to: remember what had it, and give it back
  const opener = React.useRef<HTMLElement | null>(null)
  const handover = React.useRef(false)
  const remember = () => {
    if (!opener.current) opener.current = document.activeElement as HTMLElement | null
  }
  const restore = () => {
    const el = opener.current
    opener.current = null
    if (el?.isConnected) requestAnimationFrame(() => el.focus())
  }
  const ctx = React.useMemo<Ctx>(
    () => ({
      open: (o = {}) => {
        remember()
        setEditing(o)
      },
      showConfig: (id, note) => {
        remember()
        setConf({ id, note })
      },
    }),
    [],
  )
  const confPeer = conf && state.peers.find((p) => p.id === conf.id)
  return (
    <PeerDialogContext.Provider value={ctx}>
      {children}
      {editing && (
        <PeerDialog
          key={editing.peer?.id ?? "new"}
          state={state}
          opts={editing}
          onClose={() => {
            setEditing(null)
            // a new or moved peer hands over to its config dialog, which gives focus back when it closes
            if (!handover.current) restore()
            handover.current = false
          }}
          onConfig={(id, note) => {
            handover.current = true
            setConf({ id, note })
          }}
        />
      )}
      {/* a new peer is not in the list for a moment: wait for it, so the dialog opens on the right tab */}
      {confPeer && (
        <ConfigDialog
          key={confPeer.id}
          peer={confPeer}
          note={conf?.note}
          state={state}
          onClose={() => {
            setConf(null)
            restore()
          }}
        />
      )}
    </PeerDialogContext.Provider>
  )
}

// ----------------------------------------------------------------------------- layout helpers

function Section({
  id,
  icon: Icon,
  title,
  description,
  action,
  children,
  muted,
  tone = "stone",
}: {
  /** Id of the heading, for a control the section's title labels. */
  id?: string
  icon: LucideIcon
  title: string
  description?: React.ReactNode
  action?: React.ReactNode
  children?: React.ReactNode
  muted?: boolean
  /** Each section has its own soft fill, so the form reads as distinct blocks without borders. */
  tone?: CardTone
}) {
  return (
    <section className={cn("grid grid-cols-[minmax(0,1fr)] gap-4 rounded-2xl p-4", toneClass[muted ? "stone" : tone])}>
      <div className="flex items-start gap-3 max-sm:flex-wrap">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-raised text-foreground/70">
          <Icon className="size-4" />
        </div>
        <div className="grid flex-1 gap-0.5">
          <h3 id={id} className="text-sm leading-8 font-semibold">
            {title}
          </h3>
          {description && <p className="-mt-1.5 text-sm text-muted-foreground">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

/** The peer that already receives the VPS primary public IPv4 (other than `except`), if any. */
function primaryIPv4Holder(state: AppState, except?: string) {
  return state.peers.find(
    (p) =>
      p.id !== except && !!p.public_ipv4 && (p.public_ipv4 === "auto" || p.public_ipv4 === state.settings.wan_addr4),
  )
}

/** How many sites a new one would join in a network. */
const sitesIn = (state: AppState, networkId: string) =>
  state.peers.filter((p) => p.enabled && p.network_id === networkId && p.routed_subnets.length).length

const roleTone = (t: PeerTemplate) => toneClass[TONE_CYCLE[PEER_TEMPLATES.indexOf(t) % TONE_CYCLE.length]]

function TemplatePicker({
  state,
  networkId,
  picked,
  onPick,
  ipv4Holder,
}: {
  state: AppState
  networkId?: string
  /** The one that is about to grow into the next step, or has just come back from it. */
  picked?: PeerTemplateId
  onPick: (t: PeerTemplate) => void
  ipv4Holder?: string
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {PEER_TEMPLATES.map((t) => {
        const net = state.networks.find((n) => n.id === defaultNetworkFor(state, t, networkId))
        return (
          <button
            key={t.id}
            type="button"
            onClick={() => onPick(t)}
            // on the way back, the focus returns to the card it came from
            autoFocus={t.id === picked}
            className={cn(
              "group grid content-start gap-3 rounded-2xl p-4 text-left transition-[filter] outline-none hover:brightness-[0.97] focus-visible:ring-2 focus-visible:ring-ring dark:hover:brightness-125",
              roleTone(t),
              t.id === "custom" && "grid-cols-[auto_1fr] items-center sm:col-span-2",
              t.id === picked && "morph-role",
            )}
          >
            {t.id === "custom" ? (
              <span className="flex size-9 items-center justify-center rounded-lg bg-raised transition-colors group-hover:bg-primary group-hover:text-primary-foreground">
                <t.icon className="size-4.5" />
              </span>
            ) : (
              <RolePicture
                role={t}
                sites={sitesIn(state, net?.id ?? "")}
                internet={!!net && net.egress !== "none"}
                reachable={!!t.values.public_ipv4 && !ipv4Holder && net?.egress === "nat"}
              />
            )}
            <span className="grid gap-1">
              <span className="text-sm font-semibold">{t.title}</span>
              <span className="text-sm text-muted-foreground">{t.description}</span>
              {t.id === "home" && ipv4Holder && (
                <span className="text-sm text-warning-text">
                  {ipv4Holder} has the public IPv4, so this one starts without it.
                </span>
              )}
            </span>
          </button>
        )
      })}
    </div>
  )
}

// ----------------------------------------------------------------------------- peer dialog

function Problem({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <p id={id} role="alert" className="text-sm wrap-anywhere text-destructive-text">
      {children}
    </p>
  )
}

/** A mode with a second line that says when to pick it. */
const choice = "h-auto flex-col justify-start gap-0.5 py-2 whitespace-normal"

const routingHelp: Record<Routing, string> = {
  full: "Everything goes through the VPN, and websites see the VPN's address. For a phone or laptop on networks you don't trust.",
  split:
    "Only your networks go through the tunnel. Everything else, including the internet, uses the device's own connection.",
  custom: "Only the networks you list below go through the tunnel.",
}

function PeerDialog({
  state,
  opts,
  onClose,
  onConfig,
}: {
  state: AppState
  opts: OpenOpts
  onClose: () => void
  /** Hands over to the config dialog. */
  onConfig: (id: string, note?: string) => void
}) {
  const { showConfig } = usePeerDialogs()
  const peer = opts.peer ?? null
  const initialTemplate = PEER_TEMPLATES.find((t) => t.id === opts.template)
  // A role fills in everything but the name, so "quick" asks for little more. The whole form is one
  // click further, and always there for a peer that exists.
  const [step, setStep] = React.useState<"pick" | "quick" | "form">(
    peer || initialTemplate?.id === "custom" ? "form" : initialTemplate ? "quick" : "pick",
  )
  const quick = step === "quick"
  const [template, setTemplate] = React.useState<PeerTemplate | undefined>(initialTemplate)

  const confirm = useConfirm()
  // only one peer can receive an address; the server rejects a second one
  const ipv4Holder = primaryIPv4Holder(state, peer?.id)

  const fromTemplate = (t?: PeerTemplate) => ({
    name: peer?.name ?? "",
    network_id: peer?.network_id ?? defaultNetworkFor(state, t, opts.networkId),
    routing: (peer?.routing ?? t?.values.routing ?? "full") as Routing,
    no_internet: peer?.no_internet ?? t?.values.no_internet ?? false,
    client_allowed_ips: peer?.client_allowed_ips.join(", ") ?? "",
    routed_subnets: peer?.routed_subnets.join(", ") ?? "",
    site_nat: peer?.site_nat ?? t?.values.site_nat ?? true,
    public_ipv4: peer?.public_ipv4 ?? (ipv4Holder ? "" : (t?.values.public_ipv4 ?? "")),
    public_prefixes: peer?.public_prefixes.join(", ") ?? "",
    keepalive: String(peer?.keepalive ?? t?.values.keepalive ?? 25),
    dns: peer?.dns ?? "",
    notes: peer?.notes ?? "",
    public_key: "",
  })
  // the network list someone is typing in: its last entry is not finished, so not wrong yet
  const [typing, setTyping] = React.useState<"" | "lan" | "extra">("")
  const [f, setF] = React.useState(() => fromTemplate(initialTemplate))
  // what the form held when it was opened or a role was picked, to notice unsaved input
  const [pristine, setPristine] = React.useState(f)
  const dirty = JSON.stringify(f) !== JSON.stringify(pristine)
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }))
  const [err, setErr] = React.useState("")
  const [nameErr, setNameErr] = React.useState("")
  const [lanErr, setLanErr] = React.useState("")
  const nameRef = React.useRef<HTMLInputElement>(null)
  const errRef = React.useRef<HTMLDivElement>(null)
  // a server error lands at the end of a possibly long form: bring it into view
  React.useEffect(() => {
    if (err) errRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" })
  }, [err])

  // A phone, laptop or server needs a name, a network and its routing; the router-only
  // sections wait behind "More options" unless the peer already uses them.
  const simpleRole = (t?: PeerTemplate) =>
    peer
      ? !peer.routed_subnets.length && !peer.public_prefixes.length && !peer.public_ipv4
      : t?.id === "device" || t?.id === "server"
  const [more, setMore] = React.useState(() => !!opts.lan || !simpleRole(initialTemplate))
  const lanRef = React.useRef<HTMLTextAreaElement>(null)
  // set just before the change, so the browser knows which card turns into what
  const go = (to: typeof step, change?: () => void) =>
    morph(() => {
      change?.()
      setStep(to)
      // what was wrong before may not even be on this step
      setErr("")
      setNameErr("")
      setLanErr("")
    })
  // the button that was pressed is gone with its step
  const firstStep = React.useRef(true)
  React.useEffect(() => {
    if (!firstStep.current && step !== "pick") nameRef.current?.focus({ preventScroll: true })
    firstStep.current = false
  }, [step])
  const extraRef = React.useRef<HTMLTextAreaElement>(null)
  // opened to fix a peer's networks: go straight to that field
  React.useEffect(() => {
    if (opts.lan) requestAnimationFrame(() => lanRef.current?.focus())
  }, [opts.lan])

  const close = async () => {
    if (
      dirty &&
      !(await confirm({
        title: peer ? `Discard changes to ${peer.name}?` : "Discard this peer?",
        description: "What you entered in the form is lost.",
        confirm: "Discard",
        destructive: true,
      }))
    )
      return
    onClose()
  }

  const net = state.networks.find((n) => n.id === f.network_id)
  const exitPeer = net?.egress === "peer" ? state.peers.find((p) => p.id === net.exit_peer_id) : undefined
  const isExit = !!peer?.is_exit
  const netHasInternet = net?.egress !== "none"
  const publicOn = f.public_ipv4 !== "" || toList(f.public_prefixes).length > 0
  const publicAllowed = net?.egress === "nat" && !isExit
  const internetOn = !f.no_internet && netHasInternet
  const fullBlocked = !internetOn || isExit
  const lanSubnets = toList(f.routed_subnets)
  const validLans = lanSubnets.filter(isPrefix)
  const routing = isExit || (fullBlocked && f.routing === "full") ? "split" : f.routing
  const extra = toList(f.client_allowed_ips)
  const badExtra = routing === "full" ? [] : badPrefixes(f.client_allowed_ips, typing === "extra")
  const badLans = badPrefixes(f.routed_subnets, typing === "lan")
  // the server refuses LANs that overlap; the entry still being typed may not be finished
  const settled = typing === "lan" && /[^\s,]$/.test(f.routed_subnets) ? lanSubnets.slice(0, -1) : lanSubnets
  const clash = settled.filter(isPrefix).flatMap((lan) => {
    const owner = takenBy(state, lan, peer?.id)
    return owner ? [`${lan} overlaps with “${owner}”. Every LAN needs its own addresses.`] : []
  })[0]
  const lanProblem = badLans.length ? `Not a network address: ${badLans.join(", ")}` : clash || lanErr
  const closed = lanClosed(state, f.network_id)
  // What this peer only picks up from a new config. In another network, that is everything: each has
  // its own addresses, port and server key.
  const moved = !!peer && f.network_id !== peer.network_id
  const newRoutes =
    !!peer &&
    (routing !== peer.effective_routing || (routing !== "full" && extra.join() !== peer.client_allowed_ips.join()))
  // a gateway's config also holds the forwarding and NAT rules
  const newRules = !!peer && lanSubnets.length > 0 && (!peer.routed_subnets.length || peer.site_nat !== f.site_nat)
  const reimport =
    (moved || newRoutes || newRules) && `Takes effect once ${f.name.trim() || peer.name} has its new config.`
  // the other devices only learn about a LAN from a new config of their own
  const newLans = validLans.filter((lan) => moved || !isInside(lan, peer?.routed_subnets ?? []))
  const lanHint = newLanHint(state, f.network_id, peer?.id, newLans)
  // the address goes with the network
  const shown = moved ? { ...peer, address: "new address" } : (peer ?? undefined)
  const exitReady = net?.egress !== "peer" || !!exitPeer?.enabled
  // the exit peer's own traffic can't come back out of the tunnel
  const internetAllowed = internetOn && exitReady && !isExit
  const source = {
    address: shown?.address,
    // the address goes with the network
    address6: moved ? undefined : peer?.address6,
    behind: validLans,
    // a network without NAT egress drops them on saving
    prefixes: publicAllowed ? toList(f.public_prefixes).filter(isPrefix) : [],
  }
  const flow = traffic(state, f.network_id, peer?.id, routing, extra, internetAllowed, source)
  const publicExtra = routing !== "full" && extra.some(isPublic)
  const wan4 = state.settings.wan_addrs.filter((a) => !isV6(a)).map((a) => a.split("/")[0])
  const wan6 = state.settings.wan_addrs.filter(isV6)

  // what turning the internet off took away, to put back when it is turned on again
  const beforeOff = React.useRef<Pick<typeof f, "routing" | "public_ipv4" | "public_prefixes"> | null>(null)
  // keep the form consistent with the rules the server enforces
  const setInternet = (on: boolean) => {
    const { routing, public_ipv4, public_prefixes } = f
    const back = on ? beforeOff.current : null
    beforeOff.current = on ? null : { routing, public_ipv4, public_prefixes }
    setF((x) => ({
      ...x,
      no_internet: !on,
      ...(on
        ? // unless another mode was picked in the meantime
          back && x.routing === (back.routing === "full" ? "split" : back.routing) && back
        : { routing: x.routing === "full" ? "split" : x.routing, public_ipv4: "", public_prefixes: "" }),
    }))
  }
  const setPublic4 = (on: boolean) =>
    setF((x) => ({
      ...x,
      public_ipv4: on ? "auto" : "",
      ...(on ? { routing: "full" as Routing, no_internet: false } : {}),
    }))
  const setPrefixes = (v: string) =>
    setF((x) => ({
      ...x,
      public_prefixes: v,
      ...(toList(v).length ? { routing: "full" as Routing, no_internet: false } : {}),
    }))

  const save = useApiMutation(
    () => {
      const body = {
        name: f.name,
        network_id: f.network_id,
        routing: f.routing,
        no_internet: f.no_internet,
        client_allowed_ips: toList(f.client_allowed_ips),
        routed_subnets: lanSubnets,
        site_nat: f.site_nat,
        public_ipv4: publicAllowed ? f.public_ipv4 : "",
        public_prefixes: publicAllowed ? toList(f.public_prefixes) : [],
        keepalive: Number(f.keepalive) || 0,
        dns: f.dns,
        notes: f.notes,
        ...(peer ? {} : { public_key: f.public_key }),
      }
      return peer ? api("PATCH", `/api/peers/${peer.id}`, body) : api("POST", "/api/peers", body)
    },
    {
      success: peer ? (opts.lan?.saved ?? "Peer saved") : "Peer created",
      next: [!moved && reimport, lanHint].filter(Boolean).join(" "),
      action: peer && reimport && !moved ? { label: "Show config", onClick: () => showConfig(peer.id) } : undefined,
      onSuccess: (r) => {
        // hand over to the config dialog first, so closing this one knows not to return focus
        if (!peer && r.id) onConfig(r.id)
        else if (peer && moved)
          onConfig(peer.id, `${f.name.trim()} moved to “${net?.name}” and is offline until it has this config.`)
        onClose()
      },
    },
  )

  // Forwarding a public address is the one change here that exposes a peer to the internet:
  // ask before it is saved, and say exactly what will be reachable.
  const submit = async () => {
    setErr("")
    if (!f.name.trim()) {
      setNameErr("Give the peer a name, e.g. the device it runs on.")
      nameRef.current?.focus()
      return
    }
    // everything counts now, the entry still being typed too
    setTyping("")
    const showLan = () => {
      // for a device or a server, the field is in the details
      if (quick && !lanFirst) setStep("form")
      setMore(true)
      requestAnimationFrame(() => lanRef.current?.focus())
    }
    if (badPrefixes(f.routed_subnets, false).length || validLans.some((lan) => takenBy(state, lan, peer?.id)))
      return showLan()
    if (quick && template?.id === "site" && !lanSubnets.length) {
      setLanErr("A site needs its LAN, for example 192.168.1.0/24: without it there is nothing to bridge.")
      return showLan()
    }
    if (
      routing !== "full" &&
      (badPrefixes(f.client_allowed_ips, false).length || (routing === "custom" && !extra.length))
    ) {
      if (!extra.length) setErr("Custom needs at least one network in AllowedIPs.")
      // the field may be out of sight, in the details
      setStep("form")
      requestAnimationFrame(() => extraRef.current?.focus())
      return
    }
    const pub4 = publicAllowed ? f.public_ipv4 : ""
    const prefixes = publicAllowed ? toList(f.public_prefixes) : []
    const newPrefixes = prefixes.filter((p) => !peer?.public_prefixes.includes(p))
    const pub4Changed = pub4 !== "" && pub4 !== (peer?.public_ipv4 ?? "")
    if (pub4Changed || newPrefixes.length > 0) {
      const addr = pub4 === "auto" ? state.settings.wan_addr4 || "the VPS public IPv4" : pub4
      const who = f.name.trim() || "this peer"
      const kept = [
        ...state.settings.keep_tcp.map((p) => `tcp/${p}`),
        ...state.settings.keep_udp.map((p) => `udp/${p}`),
      ]
      const ok = await confirm({
        title: pub4Changed ? `Forward ${addr} to ${who}?` : `Route public prefixes to ${who}?`,
        description: (
          <span className="grid gap-2">
            {pub4Changed && (
              <span>
                Every inbound connection to <span className="font-mono text-foreground">{addr}</span> will reach {who}{" "}
                instead of the VPS, and its outbound traffic will leave from that address.{" "}
                {kept.length > 0 ? (
                  <>
                    Only these ports stay on the VPS:{" "}
                    <span className="font-mono text-foreground">{kept.join(", ")}</span>.
                  </>
                ) : (
                  "No ports stay on the VPS."
                )}
              </span>
            )}
            {newPrefixes.length > 0 && (
              <span>
                <span className="font-mono text-foreground">{newPrefixes.join(", ")}</span> will be routed to {who}{" "}
                without NAT, and the internet can open connections to every address in{" "}
                {newPrefixes.length > 1 ? "those prefixes" : "that prefix"}.
              </span>
            )}
            <span>You can turn this off again by editing the peer.</span>
          </span>
        ),
        confirm: pub4Changed ? "Forward the address" : "Route the prefixes",
      })
      if (!ok) return
    }
    save.mutate(undefined, { onError: (e) => setErr(e.message) })
  }

  const lanSection = (
    <Section
      id="peer-lan-title"
      icon={HouseIcon}
      tone="mint"
      title="LAN behind this peer"
      description="For routers and site gateways: subnets the VPS routes to this peer and shares with every peer that can reach it."
    >
      {opts.lan && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-sunk p-2 text-xs">
          <span className="min-w-48 flex-1">{opts.lan.why}</span>
          {opts.lan.suggest && !lanSubnets.includes(opts.lan.suggest) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => set("routed_subnets", [...lanSubnets, opts.lan!.suggest!].join(", "))}
            >
              Add {opts.lan.suggest}
            </Button>
          )}
        </div>
      )}
      <Textarea
        ref={lanRef}
        aria-labelledby="peer-lan-title"
        aria-describedby={lanProblem ? "peer-lan-error" : undefined}
        aria-invalid={!!lanProblem}
        className="min-h-12 font-mono text-xs"
        value={f.routed_subnets}
        onChange={(e) => {
          setTyping("lan")
          setLanErr("")
          set("routed_subnets", e.target.value)
        }}
        onBlur={() => setTyping("")}
        placeholder="e.g. 192.168.1.0/24, fd00:1::/64"
      />
      {lanProblem && <Problem id="peer-lan-error">{lanProblem}</Problem>}
      {lanSubnets.length > 0 && (
        <div className="grid gap-2">
          <ToggleGroup
            type="single"
            variant="outline"
            aria-label="How VPN traffic enters the LAN"
            aria-describedby={closed ? undefined : "peer-lan-help"}
            selectOnArrow
            value={f.site_nat ? "nat" : "routed"}
            onValueChange={(v) => v && set("site_nat", v === "nat")}
            className="w-full items-stretch"
          >
            <ToggleGroupItem value="routed" className={choice}>
              Routed
              <span className="text-xs font-normal">This peer is the LAN's router</span>
            </ToggleGroupItem>
            <ToggleGroupItem value="nat" className={choice}>
              Masquerade (NAT)
              <span className="text-xs font-normal">Any other device, or not sure</span>
            </ToggleGroupItem>
          </ToggleGroup>
          {validLans.length > 0 && (
            <LanDiagram
              state={state}
              networkId={f.network_id}
              peer={shown}
              name={f.name}
              subnets={validLans}
              nat={f.site_nat}
              accepts={routing === "custom" ? extra : undefined}
            />
          )}
          {!closed && (
            <p id="peer-lan-help" role="status" className="text-sm text-muted-foreground sm:min-h-[2lh]">
              {f.site_nat
                ? "LAN devices see this peer's own LAN address and reply straight to it, so the LAN's router needs no changes. They can't tell VPN visitors apart."
                : isExit
                  ? `This is the exit peer, so its Linux config still hides visitors from “${net?.name}” behind its own address. LAN devices see the real address of visitors from other networks.`
                  : "LAN devices see each visitor's real address. If another device is the LAN's router, it needs a route to the VPN networks through this peer, or replies get lost."}
            </p>
          )}
          {(newRules || lanHint) && (
            <p role="status" className="text-sm font-medium">
              {newRules && `${reimport} `}
              {lanHint && `Other devices need the way to this LAN too. ${lanHint}`}
            </p>
          )}
        </div>
      )}
    </Section>
  )
  // the diagram and this text both come from `flow`, so they cannot disagree
  const routingText = isExit
    ? "This peer is the network's exit peer, so it always uses split routing."
    : publicOn && publicAllowed
      ? "Locked to full tunnel: replies to inbound traffic on the public IP must return through the VPS."
      : flow.internet === "blocked"
        ? `This device will have no internet: it goes into the tunnel, and the VPS lets nothing out. ${
            !exitReady
              ? "The network's exit peer is missing or turned off."
              : routing === "full"
                ? "Pick another mode."
                : netHasInternet
                  ? "Remove the default route (0.0.0.0/0 or ::/0) from AllowedIPs, or allow internet via VPN."
                  : "Remove the default route (0.0.0.0/0 or ::/0) from AllowedIPs, or use a network with internet."
          }`
        : routing === "custom" && flow.internet === "own" && !Object.values(flow.routes).flat().length
          ? "Nothing uses the tunnel yet. List the networks this device should reach."
          : routing !== "full" && flow.internet === "vpn"
            ? "The default route in AllowedIPs sends the internet through the VPN too, like Full tunnel."
            : flow.internet === "v6blocked"
              ? "The IPv6 default route (::/0) in AllowedIPs sends IPv6 internet into the tunnel, where it stops. IPv4 uses the device's own connection."
              : routing !== "full" && flow.internet === "v6"
                ? "The default route in AllowedIPs sends IPv6 internet through the VPN too. IPv4 uses the device's own connection."
                : routing === "full" && exitPeer
                  ? `Everything goes through the VPN, and websites see the address of ${exitPeer.name}. For a phone or laptop on networks you don't trust.`
                  : routingHelp[routing]
  const lanFirst = template?.id === "home" || template?.id === "site" || !!peer?.routed_subnets.length

  // what the role comes down to in this network, for someone who only typed a name
  const role = quick && template ? fromTemplate(template) : f
  const changed = [
    (f.routing !== role.routing || f.no_internet !== role.no_internet || !!f.client_allowed_ips.trim()) && "routing",
    f.site_nat !== role.site_nat && "NAT",
    (f.public_ipv4 !== role.public_ipv4 || !!f.public_prefixes.trim()) && "public address",
    !!f.dns.trim() && "DNS",
    !!f.public_key.trim() && "its own key",
    f.keepalive !== role.keepalive && "keepalive",
    quick && !lanFirst && lanSubnets.length > 0 && `LAN ${lanSubnets.join(", ")}`,
  ].filter((x): x is string => !!x)
  const noStaticIp = quick && template?.id === "home" && !(publicOn && publicAllowed)
  const joined = sitesIn(state, f.network_id)
  const summary = [
    template?.id === "site" && joined > 0
      ? `Joins ${joined} ${joined === 1 ? "site" : "sites"} in “${net?.name}”.`
      : `Joins “${net?.name}”.`,
    noStaticIp &&
      (publicAllowed && ipv4Holder
        ? `It gets no static IP: ${ipv4Holder.name} has the VPS's public IPv4.`
        : "It gets no static IP there: that needs a network with internet through the VPS."),
    changed.includes("routing")
      ? routingText
      : publicOn && publicAllowed
        ? `Gets everything sent to ${f.public_ipv4 === "auto" ? (wan4[0] ?? "the VPS's public IPv4") : f.public_ipv4 || "its public prefixes"}, and uses that address on the internet.`
        : flow.internet === "vpn"
          ? `All its traffic goes through the VPS${exitPeer ? ` and ${exitPeer.name}` : ""}.`
          : flow.internet === "own"
            ? "Only your networks go through the VPN. For the internet, it uses its own connection."
            : routingText,
    net?.isolate && "Peers there can't reach each other.",
    validLans.length > 0 && f.site_nat && "Its LAN sees VPN visitors under this peer's own address (NAT).",
    changed.length > 0 && `Changed by you: ${changed.join(", ")}.`,
  ]
    .filter(Boolean)
    .join(" ")

  const egressText = !netHasInternet
    ? `Network “${net?.name}” offers no internet.${["own", "v6blocked"].includes(flow.internet) ? " The device uses its own connection." : ""}`
    : isExit
      ? "Other peers in the network use the internet through this one."
      : !internetOn
        ? flow.internet === "own"
          ? "Uses its own internet, never the VPN's."
          : "The VPS lets no internet traffic out."
        : flow.internet === "own"
          ? publicExtra
            ? "Used only for the addresses you list."
            : "Allowed, but this mode doesn't use it."
          : net?.egress === "peer"
            ? exitReady
              ? `Internet leaves through ${exitPeer?.name}.`
              : "The exit peer is missing or turned off."
            : `Internet leaves from the VPS (${state.settings.wan_iface || state.settings.wan_detected || "WAN"}).`

  return (
    <Dialog open onOpenChange={(o) => !o && void close()}>
      <DialogContent className={cn("max-h-[94vh] gap-5 overflow-y-auto sm:max-w-2xl", !peer && "morph-dialog")}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {step !== "pick" && !peer && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="-ml-2"
                onClick={() => go(step === "form" && template && template.id !== "custom" ? "quick" : "pick")}
                aria-label="Back"
              >
                <ArrowLeftIcon />
              </Button>
            )}
            {peer
              ? `Edit ${peer.name}`
              : step === "pick"
                ? "What are you connecting?"
                : template && template.id !== "custom"
                  ? `New ${noStaticIp ? "home router" : template.title}`
                  : "Add peer"}
          </DialogTitle>
          <DialogDescription>
            {peer
              ? opts.lan
                ? "Changes apply immediately. Adding the network below needs no change on the device."
                : "Changes apply immediately. Routing changes require the client to re-import its config."
              : step === "pick"
                ? "Pick a role to start from – everything stays editable."
                : quick
                  ? changed.length
                    ? "Your changes in the details are kept."
                    : "The role fills in the rest. You can change everything later."
                  : template?.description}
          </DialogDescription>
        </DialogHeader>

        {step === "pick" ? (
          <TemplatePicker
            state={state}
            networkId={opts.networkId}
            picked={template?.id}
            ipv4Holder={ipv4Holder?.name}
            onPick={(t) => {
              // the card has to carry the name before the change starts
              flushSync(() => setTemplate(t))
              go(t.id === "custom" ? "form" : "quick", () => {
                const next = fromTemplate(t)
                // what was typed before going back is still true for another role
                setF({ ...next, name: f.name, notes: f.notes, routed_subnets: f.routed_subnets })
                setPristine(next)
                setMore(!simpleRole(t) || !!f.routed_subnets)
              })
            }}
          />
        ) : (
          <form
            id="peer-form"
            className="grid grid-cols-[minmax(0,1fr)] gap-4"
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            {quick && template && (
              <div className={cn("flex justify-center rounded-2xl p-4 morph-role", roleTone(template))}>
                <RolePicture
                  role={template}
                  sites={sitesIn(state, f.network_id)}
                  internet={flow.internet === "vpn"}
                  reachable={publicOn && publicAllowed}
                  open
                />
              </div>
            )}
            <div className="grid grid-cols-[minmax(0,1fr)] gap-4 sm:grid-cols-[repeat(2,minmax(0,1fr))]">
              <Field label="Name" htmlFor="p-name">
                <Input
                  id="p-name"
                  ref={nameRef}
                  value={f.name}
                  onChange={(e) => {
                    set("name", e.target.value)
                    setNameErr("")
                  }}
                  aria-invalid={!!nameErr || undefined}
                  aria-describedby={nameErr ? "p-name-err" : undefined}
                  maxLength={64}
                  autoFocus
                  placeholder={`e.g. ${template?.id === "home" ? "home-router" : template?.id === "site" ? "office" : template?.id === "server" ? "nas" : "phone"}`}
                />
                {nameErr && (
                  <p id="p-name-err" className="text-sm text-destructive-text">
                    {nameErr}
                  </p>
                )}
              </Field>
              <Field
                label="Network"
                htmlFor="p-network"
                hint={
                  moved && (
                    <span role="status" className="text-warning-text">
                      {isExit
                        ? `${peer.name} is the exit peer of its network. Choose another exit there before you move it.`
                        : `${peer.name} gets a new address and goes offline until it has its new config, which opens after you save.`}
                    </span>
                  )
                }
              >
                <Select value={f.network_id} onValueChange={(v) => set("network_id", v)}>
                  <SelectTrigger id="p-network" className="w-full">
                    <SelectValue placeholder="Choose…" />
                  </SelectTrigger>
                  <SelectContent>
                    {state.networks.map((n) => (
                      <SelectItem key={n.id} value={n.id}>
                        {n.name}
                        <span className="text-xs text-muted-foreground">
                          {n.egress === "nat"
                            ? "internet via VPS"
                            : n.egress === "peer"
                              ? "via exit peer"
                              : "private only"}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>

            {quick && (
              <>
                {lanFirst && (
                  <Field
                    label={template?.id === "site" ? "Its LAN" : "Its LAN (optional)"}
                    hint={
                      lanProblem
                        ? undefined
                        : template?.id === "site"
                          ? "The subnets behind it, for your other peers to reach."
                          : "The subnets behind it, for your other peers to reach. You can add them later."
                    }
                  >
                    <Textarea
                      ref={lanRef}
                      aria-describedby={lanProblem ? "peer-lan-error" : undefined}
                      aria-invalid={!!lanProblem}
                      className="min-h-9 font-mono text-xs"
                      value={f.routed_subnets}
                      onChange={(e) => {
                        setTyping("lan")
                        setLanErr("")
                        set("routed_subnets", e.target.value)
                      }}
                      onBlur={() => setTyping("")}
                      placeholder="e.g. 192.168.1.0/24"
                    />
                    {lanProblem && <Problem id="peer-lan-error">{lanProblem}</Problem>}
                  </Field>
                )}
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl bg-sunk py-2.5 pr-2.5 pl-3">
                  <p role="status" className="min-w-0 flex-1 basis-64 text-sm wrap-anywhere">
                    {summary}
                    {/* the other devices have work to do as well: better known now than from a message after it */}
                    {lanHint && !lanProblem && <span className="mt-1 block font-medium">{lanHint}</span>}
                  </p>
                  <Button type="button" size="sm" variant="outline" onClick={() => go("form")}>
                    Change details
                  </Button>
                </div>
              </>
            )}

            {!quick && (
              <>
                {lanFirst && lanSection}

                {/* ---------------------------------------------------------- internet & routing */}
                <Section
                  icon={WaypointsIcon}
                  tone="sky"
                  title="Internet & routing"
                  description={egressText}
                  action={
                    <label className="flex h-8 shrink-0 items-center gap-2 text-xs text-muted-foreground max-sm:basis-full max-sm:justify-between max-sm:pl-11">
                      Allow internet via VPN
                      <Switch checked={internetOn} disabled={!netHasInternet || isExit} onCheckedChange={setInternet} />
                    </label>
                  }
                >
                  <div className="grid gap-2">
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      aria-label="What goes through the tunnel"
                      aria-describedby="peer-routing-help"
                      value={routing}
                      onValueChange={(v) => v && set("routing", v as Routing)}
                      className="w-full items-stretch"
                      disabled={isExit || (publicOn && publicAllowed)}
                      selectOnArrow
                    >
                      <ToggleGroupItem value="full" disabled={fullBlocked} className={choice}>
                        Full tunnel
                        <span className="text-xs font-normal">
                          {fullBlocked && !isExit ? "Needs internet via VPN" : "Use the VPN's internet"}
                        </span>
                      </ToggleGroupItem>
                      <ToggleGroupItem value="split" className={choice}>
                        Split tunnel
                        <span className="text-xs font-normal">Just reach my networks</span>
                      </ToggleGroupItem>
                      <ToggleGroupItem value="custom" className={choice}>
                        Custom
                        <span className="text-xs font-normal">List the networks myself</span>
                      </ToggleGroupItem>
                    </ToggleGroup>
                    <p
                      id="peer-routing-help"
                      role="status"
                      className={cn(
                        "text-sm wrap-anywhere text-muted-foreground sm:min-h-[2lh]",
                        flow.internet.endsWith("blocked") && "text-warning-text",
                      )}
                    >
                      {routingText}
                      {newRoutes && !moved && <span className="font-medium text-foreground"> {reimport}</span>}
                    </p>
                  </div>
                  {/* stays in place for full tunnel, so the form does not jump under the pointer */}
                  <Field label={routing === "split" ? "Extra AllowedIPs (optional)" : "AllowedIPs"}>
                    <Textarea
                      ref={extraRef}
                      className={cn("min-h-12 font-mono text-xs", routing === "full" && "text-muted-foreground")}
                      value={routing === "full" ? "0.0.0.0/0, ::/0" : f.client_allowed_ips}
                      readOnly={routing === "full"}
                      aria-describedby={badExtra.length ? "peer-extra-error" : undefined}
                      aria-invalid={badExtra.length > 0}
                      onChange={(e) => {
                        setTyping("extra")
                        set("client_allowed_ips", e.target.value)
                      }}
                      onBlur={() => setTyping("")}
                      placeholder="e.g. 192.168.50.0/24, 10.0.0.0/8"
                    />
                    {badExtra.length > 0 && (
                      <Problem id="peer-extra-error">Not a network address: {badExtra.join(", ")}</Problem>
                    )}
                  </Field>
                  {/* below the field that changes it: it grows with every network, and must not push the field away */}
                  <RouteMap
                    state={state}
                    from={{
                      id: peer?.id,
                      networkId: f.network_id,
                      ...source,
                      publicIp: !publicAllowed
                        ? undefined
                        : f.public_ipv4 === "auto"
                          ? (peer?.public_ipv4 === "auto" && peer.public_ipv4_resolved) || wan4[0]
                          : f.public_ipv4,
                      routing,
                      extra,
                      internetAllowed,
                    }}
                    name={f.name}
                    off={peer?.enabled === false}
                    router={lanSubnets.length > 0 || template?.id === "home" || template?.id === "site"}
                    traffic={flow}
                    exit={exitPeer?.name}
                    typo={!extra.some(isPrefix) && extra.length > 0}
                  />
                </Section>

                <MoreToggle
                  open={more}
                  onToggle={() => setMore((m) => !m)}
                  controls="peer-more"
                  summary="LAN behind this peer, public IP passthrough, keepalive, DNS, your own key and notes."
                />

                <div id="peer-more" className="contents">
                  {more && !lanFirst && lanSection}

                  {/* ---------------------------------------------------------- public IP */}
                  {more && (
                    <Section
                      icon={GlobeIcon}
                      tone="peach"
                      title="Public IP passthrough"
                      muted={!publicAllowed}
                      description={
                        publicAllowed
                          ? "Give this peer the VPS's public addresses – like a static IP line delivered to your home."
                          : isExit
                            ? "Not available for exit nodes."
                            : "Only available in networks with VPS NAT egress."
                      }
                    >
                      {publicAllowed && (
                        <>
                          <SwitchRow
                            title="Forward the VPS public IPv4"
                            description={
                              <>
                                All inbound traffic to this address goes to the peer, and its outbound traffic leaves
                                from it. Stays on the VPS:{" "}
                                <span className="font-mono">
                                  {[
                                    ...state.settings.keep_tcp.map((p) => `tcp/${p}`),
                                    ...state.settings.keep_udp.map((p) => `udp/${p}`),
                                  ].join(", ") || "nothing"}
                                </span>
                                .
                              </>
                            }
                          >
                            <Switch
                              checked={f.public_ipv4 !== ""}
                              onCheckedChange={setPublic4}
                              disabled={!!ipv4Holder && wan4.length <= 1 && f.public_ipv4 === ""}
                            />
                          </SwitchRow>
                          {ipv4Holder && wan4.length <= 1 && (
                            <p className="-mt-2 text-sm text-warning-text">
                              {state.settings.wan_addr4 || "The public IPv4"} is already forwarded to {ipv4Holder.name}.
                              Turn it off there first – an address can only go to one peer.
                            </p>
                          )}
                          {f.public_ipv4 !== "" && wan4.length > 1 && (
                            <Field label="Address">
                              <Select value={f.public_ipv4} onValueChange={(v) => set("public_ipv4", v)}>
                                <SelectTrigger className="w-full">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="auto">Primary ({state.settings.wan_addr4 || "none"})</SelectItem>
                                  {wan4.map((a) => (
                                    <SelectItem key={a} value={a}>
                                      {a}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </Field>
                          )}
                          {f.public_ipv4 === "auto" && wan4.length <= 1 && (
                            <p className="-mt-2 text-sm text-muted-foreground">
                              Forwarding{" "}
                              <span className="font-mono text-foreground">{state.settings.wan_addr4 || "—"}</span>
                            </p>
                          )}
                          <Field
                            label="Routed public prefixes (IPv6, or extra IPv4)"
                            hint={
                              <>
                                Routed without NAT; inbound connections allowed. Use a prefix your provider{" "}
                                <b>routes</b> to the VPS (e.g. a /56 or /48), then delegate it to your LAN on the
                                router.
                                {wan6.length > 0 && (
                                  <>
                                    {" "}
                                    On-link on the VPS: <span className="font-mono">{wan6.join(", ")}</span>.
                                  </>
                                )}
                              </>
                            }
                          >
                            <Textarea
                              className="min-h-12 font-mono text-xs"
                              value={f.public_prefixes}
                              onChange={(e) => setPrefixes(e.target.value)}
                              placeholder="e.g. 2001:db8:abcd::/56"
                            />
                          </Field>
                        </>
                      )}
                    </Section>
                  )}

                  {/* ---------------------------------------------------------- advanced */}
                  {more && (
                    <Section icon={SettingsIcon} title="Advanced">
                      <div className="grid gap-4 sm:grid-cols-2">
                        <Field label="Persistent keepalive (s)" hint="0 disables. 25 keeps NAT mappings open.">
                          <Input
                            type="number"
                            min={0}
                            max={3600}
                            value={f.keepalive}
                            onChange={(e) => set("keepalive", e.target.value)}
                          />
                        </Field>
                        <Field label="DNS override" hint="Empty uses the network or server default.">
                          <Input
                            value={f.dns}
                            onChange={(e) => set("dns", e.target.value)}
                            placeholder={
                              state.settings.default_dns ? `default: ${state.settings.default_dns}` : "default"
                            }
                          />
                        </Field>
                      </div>
                      {!peer && (
                        <Field
                          label="Public key (optional)"
                          hint="Bring your own key – the private key never leaves the device."
                        >
                          <Input
                            className="font-mono text-xs"
                            value={f.public_key}
                            onChange={(e) => set("public_key", e.target.value)}
                            placeholder="leave empty to generate a key pair"
                          />
                        </Field>
                      )}
                      <Field label="Notes">
                        <Input value={f.notes} onChange={(e) => set("notes", e.target.value)} maxLength={500} />
                      </Field>
                      {peer && (
                        <div className="grid gap-1 rounded-lg bg-raised p-3 text-xs">
                          <div>
                            <span className="text-muted-foreground">Server AllowedIPs: </span>
                            <span className="font-mono">{peer.server_allowed_ips.join(", ")}</span>
                          </div>
                          <div>
                            <span className="text-muted-foreground">Client AllowedIPs: </span>
                            <span className="font-mono">{peer.client_allowed_ips_effective.join(", ")}</span>
                          </div>
                        </div>
                      )}
                    </Section>
                  )}
                </div>
              </>
            )}

            {err && (
              <Alert ref={errRef} variant="destructive">
                <AlertDescription>{err[0].toUpperCase() + err.slice(1)}</AlertDescription>
              </Alert>
            )}
          </form>
        )}

        {step !== "pick" && (
          <DialogFooter sticky>
            <Button variant="outline" onClick={() => void close()}>
              Cancel
            </Button>
            <Button type="submit" form="peer-form" disabled={save.isPending}>
              {peer ? "Save" : "Create peer"}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}

// ----------------------------------------------------------------------------- config dialog

/**
 * Live connection state for the peer whose config is open, so setting up a device ends with
 * "connected" instead of a silent QR code.
 */
// After this long without a first handshake, the line opens a short checklist of the usual causes.
const STUCK_AFTER_MS = 45_000
// A script still has to get to the machine and install packages, so its time starts when it is
// copied or downloaded, and is longer.
const SCRIPT_STUCK_AFTER_MS = 4 * 60_000

/** What to do on the device, for the way of setting it up that is on screen. */
const DEVICE_HELP: Record<string, { start: string; check: React.ReactNode }> = {
  conf: {
    start: "Import the config, then switch the tunnel on.",
    check: "The tunnel is switched on in the WireGuard app, and the device's clock is correct.",
  },
  linux: {
    start: "Run the script on the Linux machine.",
    check: (
      <>
        The script finished without an error, and the machine's clock is correct. There, <Mono>sudo wg show</Mono> lists
        the tunnel, and <Mono>sudo journalctl -u 'wg-quick@*'</Mono> says why it did not start.
      </>
    ),
  },
  mikrotik: {
    start: "Run the script on the router.",
    check: (
      <>
        The script ran without an error, and the router's clock is correct. There,{" "}
        <Mono>/interface wireguard peers print detail</Mono> shows the last handshake.
      </>
    ),
  },
}

function Mono({ children }: { children: React.ReactNode }) {
  return <span className="font-mono wrap-anywhere text-foreground">{children}</span>
}

function ConnectionLine({
  peer,
  setup,
  taken,
  host,
  port,
  onDone,
}: {
  peer: Peer
  /** the open tab: how this device is being set up */
  setup: string
  /** when the setup script was last copied or downloaded */
  taken: number
  host?: string
  port?: number
  onDone: () => void
}) {
  const { data: status } = useStatus(true)
  const st = peerState(peer, status)
  const s = status?.peers[peer.public_key]
  const waiting = peer.enabled && !s?.handshake
  // the log may have seen it lately, with the keys it had before
  const up = !waiting && st.tone === "on"
  const script = setup !== "conf"
  const [stuck, setStuck] = React.useState(false)
  React.useEffect(() => {
    if (!waiting) return setStuck(false)
    if (script && !taken) return
    const t = setTimeout(() => setStuck(true), script ? SCRIPT_STUCK_AFTER_MS : STUCK_AFTER_MS)
    return () => clearTimeout(t)
  }, [waiting, script, taken])
  // the moment it all works: connected while this window was open and waiting
  const [first, setFirst] = React.useState(false)
  const wasWaiting = React.useRef(false)
  React.useEffect(() => {
    if (!status) return
    if (wasWaiting.current && up) setFirst(true)
    wasWaiting.current = waiting
  }, [status, waiting, up])
  const endpoint = host && port ? `${host}:${port}` : undefined
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "grid gap-2 rounded-xl bg-sunk px-3 py-2 text-sm transition-colors duration-300",
        // the box takes the colour of where the connection stands: green once connected, amber when stuck
        up && "bg-success/20",
        stuck && waiting && status && "bg-warning/25 dark:bg-warning/20",
      )}
    >
      <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1">
        <LinkPicture peer={peer} up={up} first={first} />
        <span
          className={cn("font-medium", up && "text-success-text", stuck && waiting && status && "text-warning-text")}
        >
          {!status
            ? "Checking…"
            : waiting
              ? stuck
                ? "Still no handshake"
                : status.seen?.[peer.id]
                  ? "Waiting for a handshake"
                  : "Waiting for the first handshake"
              : up
                ? "Connected"
                : st.label}
        </span>
        <span className="text-sm text-muted-foreground">
          {status && waiting
            ? stuck
              ? "Check these, in order:"
              : DEVICE_HELP[setup].start
            : s?.handshake
              ? `${seenText(peer, status)}${s.endpoint ? ` from ${s.endpoint}` : ""}`
              : null}
        </span>
        {status && waiting && !stuck && script && (
          <button
            type="button"
            className="ml-auto flex min-h-7 items-center link text-sm"
            onClick={() => setStuck(true)}
          >
            Not connecting?
          </button>
        )}
        {up && (
          <Button size="sm" variant="outline" className="ml-auto h-7" onClick={onDone}>
            Done
          </Button>
        )}
      </div>
      {status && waiting && stuck && (
        <ol className="ml-5 list-decimal space-y-1 pb-1 text-sm text-muted-foreground marker:text-muted-foreground">
          {/* a script that failed says why, so look there before the network */}
          {script && <li>{DEVICE_HELP[setup].check}</li>}
          <li>
            The device can reach{" "}
            {endpoint ? <span className="font-mono text-foreground">{endpoint}</span> : "the server's public endpoint"}{" "}
            – it is the Endpoint line in the config.
          </li>
          <li>
            <span className="font-mono text-foreground">udp/{port ?? "<port>"}</span> is open in your provider's
            firewall or security group, not only on the host.
          </li>
          {!script && <li>{DEVICE_HELP[setup].check}</li>}
          <li>
            Still stuck?{" "}
            <a
              className="link"
              href="https://github.com/wgdash/wgdash#troubleshooting"
              target="_blank"
              rel="noreferrer"
            >
              Troubleshooting
            </a>
          </li>
        </ol>
      )}
    </div>
  )
}

function readStored(key: string) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function ConfigDialog({
  peer,
  note,
  state,
  onClose,
}: {
  peer?: Peer
  note?: string
  state?: AppState
  onClose: () => void
}) {
  const [conf, setConf] = React.useState<string | null>(null)
  const [taken, setTaken] = React.useState(0)
  const router = !!peer && (peer.routed_subnets.length > 0 || peer.public_prefixes.length > 0 || !!peer.public_ipv4)
  // the tab used last time for this peer, so a Linux gateway doesn't open on MikroTik every time
  const tabKey = `wgdash-config-tab-${peer?.id}`
  const [tab, setTab] = React.useState(() => {
    const saved = readStored(tabKey)
    return saved && ["conf", "linux", "mikrotik"].includes(saved) ? saved : router ? "mikrotik" : "conf"
  })
  React.useEffect(() => {
    if (peer) api<string>("GET", `/api/peers/${peer.id}/config`).then(setConf, (e) => toast.error(e.message))
  }, [peer])
  if (!peer) return null
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[94vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{peer.name}</DialogTitle>
          <DialogDescription>
            {/* follows the open tab, so the line above the MikroTik options talks about the router */}
            {tab === "mikrotik"
              ? "Set up a MikroTik router: choose how it should use the tunnel, then run the RouterOS script."
              : tab === "linux"
                ? "Set up a Linux machine with one script: a server, a gateway such as Proxmox, or a desktop."
                : router
                  ? "A standard WireGuard config for the router or any other WireGuard client."
                  : peer.has_private_key
                    ? "Scan with the WireGuard app, or download the config file."
                    : "Import into the device's WireGuard client."}
          </DialogDescription>
        </DialogHeader>
        {state && !state.settings.endpoint && (
          <Alert variant="warning">
            <AlertDescription>
              <p>
                No public endpoint is set, so this config points at a placeholder and cannot connect.{" "}
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    onClose()
                    location.hash = "settings"
                  }}
                >
                  Set it in Settings
                </button>{" "}
                first.
              </p>
            </AlertDescription>
          </Alert>
        )}
        {note && <p className="rounded-lg bg-sunk px-3 py-2 text-sm">{note}</p>}
        <ConnectionLine
          peer={peer}
          setup={tab}
          taken={taken}
          host={state?.settings.endpoint}
          port={state?.networks.find((n) => n.id === peer.network_id)?.port}
          onDone={onClose}
        />
        {!peer.has_private_key && tab !== "linux" && (
          <Alert variant="warning">
            <AlertDescription>
              This peer brought its own key – replace the private key placeholder with the device's private key.
            </AlertDescription>
          </Alert>
        )}
        {(peer.public_ipv4_resolved || peer.public_prefixes.length > 0) && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <LockIcon className="size-4 text-muted-foreground" />
            <span className="text-muted-foreground">Public addresses:</span>
            {peer.public_ipv4_resolved && (
              <Badge variant="public" className="font-mono">
                {peer.public_ipv4_resolved}
              </Badge>
            )}
            {peer.public_prefixes.map((p) => (
              <Badge key={p} variant="public" className="font-mono">
                {p}
              </Badge>
            ))}
          </div>
        )}
        <Tabs
          value={tab}
          onValueChange={(t) => {
            setTab(t)
            try {
              localStorage.setItem(tabKey, t)
            } catch {
              // private mode or a full store: the tab just isn't remembered
            }
          }}
        >
          <TabsList>
            <TabsTrigger value="conf">WireGuard config</TabsTrigger>
            <TabsTrigger value="linux">Linux</TabsTrigger>
            <TabsTrigger value="mikrotik">MikroTik</TabsTrigger>
          </TabsList>
          <TabsContent value="conf" className="grid gap-4 pt-2">
            {conf && peer.has_private_key && !router ? (
              <div className="grid items-start gap-4 sm:grid-cols-[auto_minmax(0,1fr)]">
                <div className="mx-auto rounded-xl bg-white p-3">
                  <QrCode value={conf} />
                </div>
                <CodeBlock text={conf} label="WireGuard config" className="max-h-64 sm:max-h-80" />
              </div>
            ) : (
              <CodeBlock text={conf ?? "Loading…"} label="WireGuard config" className="max-h-80" />
            )}
            {router && (
              <p className="text-sm text-muted-foreground">
                Includes <span className="font-mono">PostUp</span> forwarding rules for wg-quick; the Linux tab sets it
                all up for you. On OpenWrt, route all traffic through the interface and delegate the public IPv6 prefix
                to the LAN.
              </p>
            )}
            <div className="flex justify-end gap-2">
              <CopyButton variant="outline" text={() => conf ?? undefined} />
              <Button asChild>
                <a href={`/api/peers/${peer.id}/config?download=1`}>
                  <DownloadIcon /> Download .conf
                </a>
              </Button>
            </div>
          </TabsContent>
          <TabsContent value="linux" className="pt-2">
            <React.Suspense fallback={<p className="py-6 text-sm text-muted-foreground">Loading…</p>}>
              {state && !state.settings.endpoint ? (
                <p className="py-2 text-sm text-muted-foreground">
                  The setup script appears here once the public endpoint is set.
                </p>
              ) : (
                <LinuxSetup peer={peer} onTaken={() => setTaken(Date.now())} />
              )}
            </React.Suspense>
          </TabsContent>
          <TabsContent value="mikrotik" className="pt-2">
            <React.Suspense fallback={<p className="py-6 text-sm text-muted-foreground">Loading…</p>}>
              <MikroTikExport
                peer={peer}
                onTaken={() => setTaken(Date.now())}
                networkCidr={state?.networks.find((n) => n.id === peer.network_id)?.cidr}
              />
            </React.Suspense>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
