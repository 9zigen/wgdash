import * as React from "react"
import { ArrowUpCircleIcon, DownloadIcon, RefreshCwIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { Markdown } from "@/components/markdown"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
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
import { api, type UpdateInfo, useApiMutation } from "@/lib/api"
import { ago } from "@/lib/format"

export const UPDATE_COMMAND = "sudo wgdash update"

const DISMISS_KEY = "wgdash-update-dismissed" // release whose banner was closed
const SEEN_KEY = "wgdash-seen-version" // version this browser last ran against

function read(key: string): string {
  try {
    return localStorage.getItem(key) ?? ""
  } catch {
    return ""
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // private mode: the notice simply shows again next time
  }
}

function CommandLine() {
  return (
    <span className="inline-flex items-center gap-1 align-middle">
      <code className="rounded bg-chip px-1.5 py-0.5 font-mono text-xs text-foreground">{UPDATE_COMMAND}</code>
      <CopyButton variant="ghost" size="icon-sm" aria-label="Copy the update command" text={UPDATE_COMMAND} />
    </span>
  )
}

// ----------------------------------------------------------------------------- release notes

type NotesView = "latest" | "current"

const NotesContext = React.createContext<(v: NotesView) => void>(() => {})

/** Opens the release notes dialog from anywhere in the dashboard. */
export const useReleaseNotes = () => React.useContext(NotesContext)

function ReleaseNotesDialog({
  update,
  view,
  onClose,
}: {
  update: UpdateInfo
  view: NotesView | null
  onClose: () => void
}) {
  const latest = view === "latest"
  const version = latest ? update.latest : update.current
  const notes = latest ? update.notes : update.current_notes
  return (
    <Dialog open={view !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{latest ? `wgdash ${version} is available` : `What's new in ${version}`}</DialogTitle>
          <DialogDescription>
            {latest
              ? `You are running ${update.current}. Nothing is installed until you run the update yourself.`
              : "The version this server is running now."}
          </DialogDescription>
        </DialogHeader>
        {notes ? (
          <Markdown source={notes} />
        ) : (
          <p className="text-sm text-muted-foreground">No release notes were published for this version.</p>
        )}
        {latest && (
          <p className="rounded-xl bg-sunk p-3 text-sm leading-relaxed">
            To update, run <CommandLine /> on the VPS. It verifies the download, replaces the binary and restarts the
            service; peers stay connected and your configuration is kept.
          </p>
        )}
        <DialogFooter>
          {update.url && latest && (
            <Button variant="outline" asChild>
              <a href={update.url} target="_blank" rel="noreferrer">
                Open on GitHub
              </a>
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Provides the release notes dialog and tells the admin, once, when the server has been updated
 * since this browser last looked.
 */
export function ReleaseNotesProvider({ update, children }: { update: UpdateInfo; children: React.ReactNode }) {
  const [view, setView] = React.useState<NotesView | null>(null)
  const current = update.current
  const hasNotes = !!update.current_notes
  React.useEffect(() => {
    if (!current) return
    const seen = read(SEEN_KEY)
    write(SEEN_KEY, current)
    if (!seen || seen === current) return
    toast.success(`wgdash was updated to ${current}`, {
      description: hasNotes ? "See what changed in this version." : undefined,
      duration: 12000,
      action: hasNotes ? { label: "What's new", onClick: () => setView("current") } : undefined,
    })
  }, [current, hasNotes])
  return (
    <NotesContext.Provider value={setView}>
      {children}
      <ReleaseNotesDialog update={update} view={view} onClose={() => setView(null)} />
    </NotesContext.Provider>
  )
}

// ----------------------------------------------------------------------------- notices

/** Header marker shown for as long as a newer release exists. */
export function UpdatePill({ update }: { update: UpdateInfo }) {
  const show = useReleaseNotes()
  if (!update.available) return null
  return (
    <Button
      variant="outline"
      size="sm"
      className="mr-2 h-7 gap-1.5 rounded-full px-2.5 text-xs"
      onClick={() => show("latest")}
    >
      <ArrowUpCircleIcon className="size-3.5" />
      <span className="font-mono">{update.latest}</span>
      <span className="sr-only">is available: show the release notes</span>
    </Button>
  )
}

/** Banner for a newly found release; closing it leaves the header marker until the update is installed. */
export function UpdateBanner({ update }: { update: UpdateInfo }) {
  const show = useReleaseNotes()
  const [dismissed, setDismissed] = React.useState(() => read(DISMISS_KEY))
  if (!update.available || dismissed === update.latest) return null
  return (
    <Alert>
      <DownloadIcon />
      <AlertTitle className="flex items-center gap-2">
        wgdash {update.latest} is available
        <Button
          variant="ghost"
          size="icon-sm"
          className="-my-1 ml-auto"
          aria-label="Close this notice"
          onClick={() => {
            write(DISMISS_KEY, update.latest)
            setDismissed(update.latest)
          }}
        >
          <XIcon />
        </Button>
      </AlertTitle>
      <AlertDescription>
        <p>
          You are running {update.current}. To update, run <CommandLine /> on the VPS – peers stay connected and your
          configuration is kept.{" "}
          <button type="button" className="link" onClick={() => show("latest")}>
            See what's new
          </button>
        </p>
      </AlertDescription>
    </Alert>
  )
}

/** Settings card: installed version, latest release, release notes, manual check. */
export function UpdateCard({ update }: { update: UpdateInfo }) {
  const show = useReleaseNotes()
  const check = useApiMutation(() => api<UpdateInfo & { ok: boolean }>("POST", "/api/update/check"))
  const now = Math.floor(Date.now() / 1000)
  // no release published yet is not a fault worth a red line
  const quietError = /\b404\b/.test(update.error)
  return (
    <Card tone="sand">
      <CardHeader>
        <CardTitle>Software</CardTitle>
        <CardDescription>
          {update.enabled
            ? "wgdash asks GitHub for new releases twice a day. Nothing is installed automatically."
            : "Update checks are turned off (WGDASH_UPDATE_CHECK=0)."}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">Installed</span>
          <Badge variant="outline" className="font-mono">
            {update.current || "unknown"}
          </Badge>
          {update.latest && (
            <>
              <span className="text-muted-foreground">Latest</span>
              <Badge variant={update.available ? "secondary" : "outline"} className="font-mono">
                {update.latest}
              </Badge>
            </>
          )}
          {update.enabled && (
            <span className="text-xs text-muted-foreground">
              {update.checked_at ? `checked ${ago(update.checked_at, now)}` : "not checked yet"}
            </span>
          )}
        </div>
        {update.error && !quietError && (
          <p className="text-sm text-destructive-text">The last check failed: {update.error}</p>
        )}
        {update.error && quietError && (
          <p className="text-sm text-muted-foreground">No release has been published to compare with yet.</p>
        )}
        {update.available ? (
          <p className="leading-relaxed">
            Run <CommandLine /> on the VPS. It downloads the release, verifies its checksum, replaces the binary and
            restarts the service.
          </p>
        ) : (
          update.latest && !update.error && <p className="text-muted-foreground">You are up to date.</p>
        )}
      </CardContent>
      <CardFooter className="flex-wrap justify-end gap-2">
        {update.available && (
          <Button variant="outline" onClick={() => show("latest")}>
            What's new in {update.latest}
          </Button>
        )}
        {update.current_notes && (
          <Button variant="outline" onClick={() => show("current")}>
            Release notes for {update.current}
          </Button>
        )}
        {update.enabled && (
          <Button
            variant="outline"
            disabled={check.isPending}
            onClick={() =>
              check.mutate(undefined, {
                onError: (e) => toast.error(e.message),
                onSuccess: (r) => {
                  const u = r as unknown as UpdateInfo
                  if (u.error && !/\b404\b/.test(u.error))
                    toast.error("Could not check for updates", { description: u.error })
                  else toast.success(u.available ? `wgdash ${u.latest} is available` : "You are up to date")
                },
              })
            }
          >
            <RefreshCwIcon className={check.isPending ? "animate-spin" : ""} /> Check now
          </Button>
        )}
      </CardFooter>
    </Card>
  )
}
