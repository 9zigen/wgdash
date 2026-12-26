import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  ActivityIcon,
  CheckIcon,
  ChevronDownIcon,
  LaptopIcon,
  Loader2Icon,
  LockIcon,
  ServerCogIcon,
  LogOutIcon,
  MoonIcon,
  NetworkIcon,
  RouteIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SunIcon,
  TriangleAlertIcon,
  UsersIcon,
} from "lucide-react"
import { toast } from "sonner"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useTheme } from "@/hooks/use-theme"
import { api, ApiError, useApiMutation, useAppState, useStatus } from "@/lib/api"
import { MovedPage } from "@/components/https-moved"
import { useMoved } from "@/lib/moved"
import { ago } from "@/lib/format"
import { cn } from "@/lib/utils"
import { LazyPage } from "@/components/page-boundary"
import { PeerDialogProvider } from "@/components/peer-dialog"
import { ReleaseNotesProvider, UpdateBanner, UpdatePill } from "@/components/update-notice"
import { LoginPage } from "@/pages/login"
import { NetworksPage } from "@/pages/networks"
import { PeersPage } from "@/pages/peers"

// Peers and Networks load with the app; the other pages load the first time they are opened.
const RoutingPage = React.lazy(() => import("@/pages/routing").then((m) => ({ default: m.RoutingPage })))
const ActivityPage = React.lazy(() => import("@/pages/activity").then((m) => ({ default: m.ActivityPage })))
const SecurityPage = React.lazy(() => import("@/pages/security").then((m) => ({ default: m.SecurityPage })))
const HostPage = React.lazy(() => import("@/pages/host").then((m) => ({ default: m.HostPage })))
const SettingsPage = React.lazy(() => import("@/pages/settings").then((m) => ({ default: m.SettingsPage })))

const TABS = [
  { id: "peers", label: "Peers", icon: UsersIcon },
  { id: "networks", label: "Networks", icon: NetworkIcon },
  { id: "routing", label: "Routing", icon: RouteIcon },
  { id: "activity", label: "Activity", icon: ActivityIcon },
  { id: "security", label: "Security", icon: LockIcon },
  { id: "host", label: "Host", icon: ServerCogIcon },
  { id: "settings", label: "Settings", icon: SettingsIcon },
] as const

function useHashTab() {
  const read = () => {
    // a tab may keep its own view after "?" (#activity?f=refused&q=phone)
    const h = location.hash.slice(1).split("?")[0]
    return TABS.some((t) => t.id === h) ? h : "peers"
  }
  const [tab, setTab] = React.useState(read)
  React.useEffect(() => {
    const on = () => setTab(read())
    window.addEventListener("hashchange", on)
    return () => window.removeEventListener("hashchange", on)
  }, [])
  // each tab keeps its own scroll position instead of inheriting the previous tab's
  const scroll = React.useRef<Record<string, number>>({})
  const current = React.useRef(tab)
  React.useLayoutEffect(() => {
    if (current.current === tab) return
    current.current = tab
    const top = scroll.current[tab] ?? 0
    window.scrollTo({ top, behavior: "instant" })
    if (window.scrollY >= top - 1) return
    // The tab may still be loading and too short to reach its old position: keep restoring it
    // while it grows, for a moment, unless the user scrolls first.
    const ro = new ResizeObserver(() => {
      window.scrollTo({ top, behavior: "instant" })
      if (window.scrollY >= top - 1) stop()
    })
    const stop = () => {
      ro.disconnect()
      clearTimeout(timer)
      for (const e of ["wheel", "touchstart", "keydown"]) window.removeEventListener(e, stop)
    }
    const timer = setTimeout(stop, 1500)
    for (const e of ["wheel", "touchstart", "keydown"]) window.addEventListener(e, stop, { passive: true })
    ro.observe(document.body)
    return stop
  }, [tab])
  const go = (t: string) => {
    scroll.current[current.current] = window.scrollY
    location.hash = t
  }
  return [tab, go] as const
}

/** Publishes the sticky header's height as --app-header, so sticky table headings sit below it. */
function trackHeaderHeight(el: HTMLElement | null) {
  if (!el) return
  const ro = new ResizeObserver(() =>
    document.documentElement.style.setProperty("--app-header", `${el.offsetHeight}px`),
  )
  ro.observe(el)
  return () => ro.disconnect()
}

function ThemeMenu() {
  const { setTheme, resolved } = useTheme()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="Theme">
          {resolved === "dark" ? <MoonIcon /> : <SunIcon />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => setTheme("light")}>
          <SunIcon /> Light
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setTheme("dark")}>
          <MoonIcon /> Dark
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setTheme("system")}>
          <LaptopIcon /> System
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Edits reach the host on their own, so the header shows when that last happened. It only asks
// for action when the last apply failed; re-applying by hand stays one click away either way.
function SyncStatus({
  last,
  pending,
  onApply,
}: {
  last: { errors: string[]; at: number }
  pending: boolean
  onApply: () => void
}) {
  const failed = last.errors.length > 0
  const when = last.at ? ago(last.at, Math.floor(Date.now() / 1000)) : ""
  const label = failed ? "Apply failed – retry" : last.at ? `Applied ${when}` : "Apply to host"
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant={failed ? "outline" : "ghost"}
          size="sm"
          className={cn(
            "gap-1.5 px-2",
            failed
              ? "border-destructive/40 text-destructive-text hover:bg-destructive/10 hover:text-destructive-text"
              : "font-normal text-muted-foreground",
          )}
          disabled={pending}
          onClick={onApply}
        >
          {pending ? (
            <Loader2Icon className="animate-spin" />
          ) : failed ? (
            <TriangleAlertIcon />
          ) : (
            <CheckIcon className="text-success" />
          )}
          <span className="sr-only sm:not-sr-only">{pending ? "Applying…" : label}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent className="max-w-64">
        {failed
          ? "The last apply to the host had errors. Click to try again."
          : "Changes apply to the host automatically. Click to write the configuration again, e.g. after editing the host by hand."}
      </TooltipContent>
    </Tooltip>
  )
}

// On a phone, several setup notices would push the page's own content below the fold: there they
// fold into one strip with a count until opened. Wider screens show them as they are.
function Notices({ count, children }: { count: number; children: React.ReactNode }) {
  const [open, setOpen] = React.useState(false)
  if (!count) return null
  const folded = count > 1 && !open
  return (
    <>
      {count > 1 && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls="notices"
          onClick={() => setOpen((o) => !o)}
          className="flex items-center gap-2 rounded-xl bg-warning/25 px-4 py-2.5 text-left text-sm font-medium text-warning-text outline-none focus-visible:ring-2 focus-visible:ring-ring sm:hidden dark:bg-warning/20"
        >
          <TriangleAlertIcon className="size-4 shrink-0" />
          <span className="flex-1">{count} notices about this server</span>
          <ChevronDownIcon className={cn("size-4 transition-transform", open && "rotate-180")} />
        </button>
      )}
      <div id="notices" className={cn("grid gap-4", folded && "max-sm:hidden")}>
        {children}
      </div>
    </>
  )
}

export default function App() {
  const state = useAppState()
  const unauthorized = state.error instanceof ApiError && state.error.status === 401
  const status = useStatus(!!state.data && !unauthorized)
  const [tab, setTab] = useHashTab()
  const tabLabel = TABS.find((t) => t.id === tab)?.label ?? "Peers"
  // the browser tab and history name the page you are on
  React.useEffect(() => {
    document.title = `${tabLabel} · wgdash`
  }, [tabLabel])
  const moved = useMoved()
  const qc = useQueryClient()
  const reapply = useApiMutation(() => api("POST", "/api/apply"), { success: "Configuration applied" })

  if (moved) return <MovedPage moved={moved} />
  if (unauthorized) return <LoginPage />
  if (state.error) {
    return (
      <div className="mx-auto max-w-md p-8">
        <Alert variant="destructive">
          <TriangleAlertIcon />
          <AlertTitle>Cannot reach wgdash</AlertTitle>
          <AlertDescription>{state.error.message}</AlertDescription>
        </Alert>
      </div>
    )
  }
  if (!state.data) return null
  const s = state.data
  const live = !status.isError

  return (
    <ReleaseNotesProvider update={s.update}>
      <PeerDialogProvider state={s}>
        <div className="min-h-svh">
          <Tabs value={tab} onValueChange={setTab} className="gap-0">
            <header ref={trackHeaderHeight} className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur">
              {/* a single tab bar (no duplicate tab IDs): it wraps onto its own row below lg */}
              <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center gap-x-4 px-4">
                <div className="flex h-14 items-center gap-2 font-semibold">
                  <div className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
                    <ShieldCheckIcon className="size-4" />
                  </div>
                  wgdash
                </div>
                <TabsList
                  variant="nav"
                  className="order-last mb-2 h-auto w-full sm:h-9 lg:order-2 lg:mb-0 lg:w-fit lg:shrink-0"
                >
                  {TABS.map((t) => (
                    <TabsTrigger
                      key={t.id}
                      value={t.id}
                      className="min-w-0 flex-auto flex-col gap-0.5 px-0 py-1.5 text-[11px] leading-none tracking-tight min-[360px]:text-xs min-[360px]:leading-none sm:flex-row sm:gap-1.5 sm:px-2 sm:py-1 sm:text-sm sm:tracking-normal lg:flex-none lg:px-3"
                    >
                      <t.icon /> <span className="max-w-full truncate">{t.label}</span>
                    </TabsTrigger>
                  ))}
                </TabsList>
                <div className="ml-auto flex h-14 items-center gap-1 lg:order-3">
                  <UpdatePill update={s.update} />
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="mr-2 hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
                        <span className={`size-2 rounded-full ${live ? "bg-success" : "bg-destructive"}`} />
                        {live ? "Live" : "Offline"}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>Peer status refreshes every 5 seconds</TooltipContent>
                  </Tooltip>
                  <SyncStatus
                    last={s.last_apply}
                    pending={reapply.isPending}
                    onApply={() => reapply.mutate(undefined, { onError: (e) => toast.error(e.message) })}
                  />
                  <ThemeMenu />
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Sign out"
                        onClick={async () => {
                          await api("POST", "/api/logout")
                          qc.clear()
                          qc.invalidateQueries()
                        }}
                      >
                        <LogOutIcon />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Sign out</TooltipContent>
                  </Tooltip>
                </div>
              </div>
            </header>

            <main className="mx-auto grid w-full max-w-7xl grid-cols-[minmax(0,1fr)] gap-4 px-4 py-6">
              <h1 className="sr-only">{tabLabel}</h1>
              <UpdateBanner update={s.update} />
              <Notices count={[s.dry_run, !s.settings.endpoint, s.warnings.length > 0].filter(Boolean).length}>
                {s.dry_run && (
                  <Alert variant="warning">
                    <TriangleAlertIcon />
                    <AlertTitle>Dry-run mode</AlertTitle>
                    <AlertDescription>Nothing is applied to the host (WGDASH_DRY_RUN=1).</AlertDescription>
                  </Alert>
                )}
                {!s.settings.endpoint && (
                  <Alert variant="warning">
                    <TriangleAlertIcon />
                    <AlertTitle>No public endpoint set</AlertTitle>
                    <AlertDescription>
                      <p>
                        Client configs point at a placeholder.{" "}
                        <button className="link" onClick={() => setTab("settings")}>
                          Set it in Settings
                        </button>
                        .
                      </p>
                    </AlertDescription>
                  </Alert>
                )}
                {s.warnings.length > 0 && (
                  <Alert variant="warning">
                    <TriangleAlertIcon />
                    <AlertTitle>Check your setup</AlertTitle>
                    <AlertDescription>
                      {s.warnings.map((w, i) => (
                        <p key={i}>{w}</p>
                      ))}
                    </AlertDescription>
                  </Alert>
                )}
              </Notices>
              {s.last_apply.errors.length > 0 && (
                <Alert variant="destructive">
                  <TriangleAlertIcon />
                  <AlertTitle>The last apply had errors</AlertTitle>
                  <AlertDescription>
                    {s.last_apply.errors.map((e, i) => (
                      <p key={i} className="font-mono text-xs">
                        {e}
                      </p>
                    ))}
                    <Button
                      size="sm"
                      variant="outline"
                      className="mt-1"
                      disabled={reapply.isPending}
                      onClick={() => reapply.mutate(undefined, { onError: (e) => toast.error(e.message) })}
                    >
                      {reapply.isPending && <Loader2Icon className="animate-spin" />}
                      Retry apply
                    </Button>
                  </AlertDescription>
                </Alert>
              )}

              <TabsContent value="peers">
                <PeersPage state={s} status={status.data} />
              </TabsContent>
              <TabsContent value="networks">
                <NetworksPage state={s} />
              </TabsContent>
              <TabsContent value="routing">
                <LazyPage>
                  <RoutingPage state={s} />
                </LazyPage>
              </TabsContent>
              <TabsContent value="activity">
                <LazyPage>
                  <ActivityPage state={s} status={status.data} />
                </LazyPage>
              </TabsContent>
              <TabsContent value="security">
                <LazyPage>
                  <SecurityPage state={s} />
                </LazyPage>
              </TabsContent>
              <TabsContent value="host">
                <LazyPage>
                  <HostPage />
                </LazyPage>
              </TabsContent>
              {/* stays mounted, so unsaved settings survive a look at another tab */}
              <TabsContent value="settings" forceMount className="data-[state=inactive]:hidden">
                <LazyPage>
                  <SettingsPage state={s} />
                </LazyPage>
              </TabsContent>
            </main>
          </Tabs>
        </div>
      </PeerDialogProvider>
    </ReleaseNotesProvider>
  )
}
