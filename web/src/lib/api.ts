import { setMoved } from "@/lib/moved"
import { QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

export type Egress = "nat" | "peer" | "none"
export type Routing = "full" | "split" | "custom"

export interface Network {
  id: string
  name: string
  iface: string
  port: number
  cidr: string
  cidr6: string
  mtu: number
  dns: string
  egress: Egress
  exit_peer_id: string
  isolate: boolean
  public_key: string
  server_ip: string
  server_ip6: string
}

export interface Peer {
  id: string
  network_id: string
  name: string
  routing: Routing
  client_allowed_ips: string[]
  routed_subnets: string[]
  keepalive: number
  enabled: boolean
  site_nat: boolean
  notes: string
  dns: string
  public_key: string
  address: string
  address6: string
  created: number
  has_private_key: boolean
  is_exit: boolean
  client_allowed_ips_effective: string[]
  server_allowed_ips: string[]
  no_internet: boolean
  public_ipv4: string // "" | "auto" | address
  public_prefixes: string[]
  effective_routing: Routing
  internet: "vps" | "exit" | "local" | "blocked" | "exit-node"
  reaches: string[]
  public_ipv4_resolved: string
}

export interface AppState {
  settings: {
    endpoint: string
    wan_iface: string
    default_dns: string
    keep_ports: string[]
    wan_detected: string
    wan_addrs: string[]
    wan_addr4: string
    keep_tcp: string[]
    keep_udp: string[]
    access_allow: string[]
    dashboard_access: "local" | "vpn" | "public"
    dashboard_port: number
  }
  networks: Network[]
  peers: Peer[]
  /** pairs of networks whose peers may connect to each other */
  links: [string, string][]
  /** [from, to]: peers in from may connect to those in to, which can only reply */
  one_way: [string, string][]
  last_apply: { errors: string[]; at: number }
  warnings: string[]
  dry_run: boolean
  update: UpdateInfo
}

export interface UpdateInfo {
  enabled: boolean
  current: string
  latest: string
  url: string
  available: boolean
  checked_at: number
  error: string
  /** release notes (Markdown) of the newer release, and of the running version */
  notes: string
  current_notes: string
}

export interface PeerStatus {
  iface: string
  endpoint: string
  handshake: number
  rx: number
  tx: number
}

export interface Status {
  now: number
  peers: Record<string, PeerStatus>
  /** by peer ID: when the connection log last saw the peer, which outlives an interface restart */
  seen?: Record<string, number>
}

export interface Plan {
  wan: string
  wan_addr4: string
  keep_tcp: string[]
  keep_udp: string[]
  interfaces: { iface: string; conf: string; commands: string[] }[]
  routes: string[]
  nft: string
}

export interface MutationResult {
  ok: boolean
  apply_errors: string[]
  id?: string
  /** the change replaced the self-signed certificate: its new SHA-256 fingerprint */
  cert_replaced?: string
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** the JSON error body, when there was one (e.g. `need_code` from the login) */
    public data: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

export interface SignIn {
  at: number
  ip: string
  method: string
  ok: boolean
  detail: string
  count: number
}

export type ConnEventKind = "connected" | "roamed" | "disconnected" | "rejected"
export type ConnRefusal = "unknown-key" | "bad-mac" | "bad-source" | "bad-response"

/** One line of the WireGuard connection log. */
export interface ConnEvent {
  at: number
  kind: ConnEventKind
  reason?: ConnRefusal
  iface: string
  network_id?: string
  peer_id?: string
  /** the peer's name when it happened, kept after the peer is deleted */
  peer?: string
  endpoint?: string
  /** the previous address for "roamed", the address the peer used for "bad-source" */
  from?: string
  count?: number
  /** for folded refusals, when the first came ("at" is the latest) */
  first?: number
}

export interface ConnLog {
  events: ConnEvent[]
  log_refused: boolean
  /** how many events are kept; when full, each new one overwrites the oldest */
  limit: number
  limit_min: number
  limit_max: number
}

export interface PasskeyInfo {
  id: string
  name: string
  rp_id: string
  created: number
  last_used: number
  usable: boolean
}

export interface Security {
  totp_enabled: boolean
  recovery_left: number
  passkeys: PasskeyInfo[]
  passkey_host: string
  passkey_error: string
  password_login: boolean
  signins: SignIn[]
  client_ip: string
  via_proxy: boolean
  tls: "" | "self" | "auto"
  /** the certificate behind it; null when the server cannot tell */
  https: HttpsInfo | null
  secure: boolean
}

export interface CertInfo {
  names: string[]
  issuer: string
  not_after: number
  /** SHA-256, as a browser shows it for the certificate */
  fingerprint: string
  self_signed: boolean
}

export interface HttpsInfo {
  mode: "" | "self" | "auto"
  /** the certificate served in this mode; null when there is none yet */
  cert: CertInfo | null
  /** a Let's Encrypt certificate is being requested right now */
  pending: boolean
  /** why the last request for one failed */
  error: string
}

/** The answer to a change of HTTPS mode. */
export interface HttpsResult extends MutationResult {
  /** where this page lives now, when its own address moved between HTTP and HTTPS */
  reopen?: string
  /** this page's session ended with the others: sign in again at the new address */
  signed_out?: boolean
  /** SHA-256 of the self-signed certificate that answers at the new address, when it will */
  fingerprint?: string
  https?: HttpsInfo
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-WGDash": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const ct = res.headers.get("content-type") ?? ""
  const data = ct.includes("json") ? await res.json() : await res.text()
  if (!res.ok) {
    const msg = typeof data === "object" && data?.detail ? data.detail : String(data || res.statusText)
    throw new ApiError(res.status, msg, typeof data === "object" && data ? data : {})
  }
  return data as T
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 2,
      refetchOnWindowFocus: true,
    },
  },
})

export const useAppState = () => useQuery({ queryKey: ["state"], queryFn: () => api<AppState>("GET", "/api/state") })

export const useStatus = (enabled: boolean) =>
  useQuery({
    queryKey: ["status"],
    queryFn: () => api<Status>("GET", "/api/status"),
    refetchInterval: 5000,
    enabled,
  })

export const useSecurity = () =>
  useQuery({
    queryKey: ["security"],
    queryFn: () => api<Security>("GET", "/api/security"),
    // a certificate that is being requested arrives within a minute: show it without a reload
    refetchInterval: (q) => (q.state.data?.https?.pending ? 3000 : false),
  })

export const useConnLog = () =>
  useQuery({ queryKey: ["connlog"], queryFn: () => api<ConnLog>("GET", "/api/connlog"), refetchInterval: 10000 })

export type HostSettings = {
  firewall: boolean
  open_ports: string[]
  ssh_guard: boolean
  trust_vpn: boolean
  harden: boolean
}

export type HostCheck = {
  id: string
  title: string
  status: "ok" | "warn" | "bad" | "unknown"
  detail: string
  fix?: string
  action?: "firewall" | "ssh_guard" | "harden"
}

export type HostInfo = {
  settings: HostSettings
  host: {
    ssh_ports: string[]
    listening: string[]
    open_tcp: string[]
    open_udp: string[]
    always_tcp: string[]
    always_udp: string[]
    closed: string[]
    checks: HostCheck[]
  }
}

export const useHost = () => useQuery({ queryKey: ["host"], queryFn: () => api<HostInfo>("GET", "/api/host") })

export const usePlan = () => useQuery({ queryKey: ["plan"], queryFn: () => api<Plan>("GET", "/api/plan") })

/** A mutation that refreshes state afterwards and toasts the result. */
export function useApiMutation<V = void>(
  fn: (vars: V) => Promise<MutationResult | { ok: boolean }>,
  opts: {
    success?: string
    /** What is left to do, shown under the message, with a button that helps with it. */
    next?: string
    action?: { label: string; onClick: () => void }
    onSuccess?: (r: MutationResult) => void
  } = {},
) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: fn,
    onSuccess: (r) => {
      const res = r as MutationResult
      // over HTTPS this page's next request would fail on a certificate its browser has not seen
      if (res.cert_replaced && window.location.protocol === "https:")
        setMoved({
          reopen: window.location.origin,
          reason: "certificate",
          fingerprint: res.cert_replaced,
          warns: "always",
        })
      if (res.apply_errors?.length)
        toast.warning("Saved, but applying to the host failed", { description: res.apply_errors[0] })
      else if (opts.success)
        toast.success(
          opts.success,
          // instructions stay long enough to act on
          opts.next ? { description: opts.next, action: opts.action, duration: 15_000, closeButton: true } : undefined,
        )
      opts.onSuccess?.(res)
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["state"] })
      qc.invalidateQueries({ queryKey: ["plan"] })
      qc.invalidateQueries({ queryKey: ["security"] })
      qc.invalidateQueries({ queryKey: ["host"] })
    },
  })
}
