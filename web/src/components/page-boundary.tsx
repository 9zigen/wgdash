import * as React from "react"

import { Button } from "@/components/ui/button"
import { isReloading } from "@/lib/outdated"

/** Keeps a page that fails from taking the rest of the dashboard with it. */
export class PageBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    // about to load again: no message that is gone before anyone can read it
    if (isReloading()) return null
    return (
      <div role="alert" className="grid justify-items-start gap-3 rounded-2xl bg-tint-stone p-6">
        <div className="grid gap-1">
          <h2 className="font-semibold">This page could not be shown</h2>
          <p className="text-sm text-muted-foreground">
            wgdash may have been updated, or the connection to it was lost. Your VPN is not affected.
          </p>
        </div>
        <Button onClick={() => location.reload()}>Reload the dashboard</Button>
      </div>
    )
  }
}

/** A page whose code is loaded when it is first opened. */
export function LazyPage({ children }: { children: React.ReactNode }) {
  return (
    <PageBoundary>
      <React.Suspense fallback={null}>{children}</React.Suspense>
    </PageBoundary>
  )
}
