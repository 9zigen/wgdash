import * as React from "react"
import { XIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

import { EASE_OUT, recentOrigin, reducedMotion } from "@/lib/motion"
import { cn } from "@/lib/utils"

function Dialog(props: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger(props: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal(props: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose(props: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-black/50 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0",
        className,
      )}
      {...props}
    />
  )
}

// The panel opens by growing out of the control that was clicked (a clip-path morph, so the
// content is never squashed), and when its content changes size it grows into the new shape.
//
// It runs from a callback ref, not a layout effect: inside Radix's portal and presence wrappers
// the panel node is attached after the component's own layout effects, so an effect saw null.
function morph(el: HTMLDivElement): (() => void) | undefined {
  if (reducedMotion()) return
  const to = el.getBoundingClientRect()
  const radius = getComputedStyle(el).borderRadius || "10px"
  const from = recentOrigin()
  const open = `inset(0px 0px 0px 0px round ${radius})`
  if (from && to.width > 0 && to.height > 0) {
    const keep = 44 // always start from a visible piece of the panel
    const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), Math.max(max, 0))
    const top = clamp(from.top - to.top, to.height - keep)
    const left = clamp(from.left - to.left, to.width - keep)
    const bottom = clamp(to.bottom - from.bottom, to.height - top - keep)
    const right = clamp(to.right - from.right, to.width - left - keep)
    const dx = (from.left + from.width / 2 - (to.left + to.width / 2)) * 0.1
    const dy = (from.top + from.height / 2 - (to.top + to.height / 2)) * 0.1
    el.animate(
      [
        {
          clipPath: `inset(${top}px ${right}px ${bottom}px ${left}px round 12px)`,
          transform: `translate(${dx}px, ${dy}px) scale(0.98)`,
          opacity: 0.4,
        },
        { clipPath: open, transform: "none", opacity: 1 },
      ],
      { duration: 380, easing: EASE_OUT },
    )
  } else {
    el.animate(
      [
        { opacity: 0, transform: "scale(0.97)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 220, easing: EASE_OUT },
    )
  }
  let w = el.offsetWidth
  let h = el.offsetHeight
  const ro = new ResizeObserver(() => {
    const dw = el.offsetWidth - w
    const dh = el.offsetHeight - h
    w = el.offsetWidth
    h = el.offsetHeight
    if (dw < 12 && dh < 12) return // shrinking and small changes need no help
    const x = Math.max(dw, 0) / 2
    const y = Math.max(dh, 0) / 2
    el.animate([{ clipPath: `inset(${y}px ${x}px ${y}px ${x}px round ${radius})` }, { clipPath: open }], {
      duration: 300,
      easing: EASE_OUT,
    })
  })
  ro.observe(el)
  return () => ro.disconnect()
}

function DialogPanel({
  className,
  children,
  showCloseButton = true,
  ref,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & { showCloseButton?: boolean }) {
  // Radix composes this ref with its own and may re-attach it on any re-render, so the morph
  // starts once per panel node and is stopped when the panel unmounts.
  const node = React.useRef<HTMLDivElement | null>(null)
  const stop = React.useRef<(() => void) | undefined>(undefined)
  const morphRef = React.useCallback(
    (el: HTMLDivElement | null) => {
      if (typeof ref === "function") ref(el)
      else if (ref) ref.current = el
      if (!el || el === node.current) return
      stop.current?.()
      node.current = el
      stop.current = morph(el)
    },
    [ref],
  )
  React.useEffect(() => () => stop.current?.(), [])
  return (
    <DialogPrimitive.Content
      ref={morphRef}
      data-slot="dialog-content"
      className={cn(
        "fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] scroll-pt-3 grid-cols-[minmax(0,1fr)] gap-4 rounded-lg border bg-background p-4 shadow-lg duration-200 has-data-sticky:scroll-pb-30 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 sm:max-w-lg sm:p-6 sm:has-data-sticky:scroll-pb-20",
        className,
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close
          data-slot="dialog-close"
          // it sits at the top of a panel that may be scrolled down when the keyboard gets here
          onFocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest" })}
          className="absolute top-4 right-4 rounded-xs opacity-70 ring-offset-background transition-opacity after:absolute after:-inset-3 hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
        >
          <XIcon />
          <span className="sr-only">Close</span>
        </DialogPrimitive.Close>
      )}
    </DialogPrimitive.Content>
  )
}

function DialogContent(props: React.ComponentProps<typeof DialogPrimitive.Content> & { showCloseButton?: boolean }) {
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay />
      <DialogPanel {...props} />
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      {...props}
    />
  )
}

// `sticky` keeps the actions in view at the bottom of a long, scrolling dialog form. The panel leaves
// room for them when it scrolls to a field, so keyboard focus never ends up behind the buttons.
function DialogFooter({ className, sticky, ...props }: React.ComponentProps<"div"> & { sticky?: boolean }) {
  return (
    <div
      data-slot="dialog-footer"
      data-sticky={sticky || undefined}
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        sticky &&
          "sticky -bottom-4 z-10 -mx-4 -mt-1 -mb-4 border-t bg-background px-4 py-3 sm:-bottom-6 sm:-mx-6 sm:-mb-6 sm:px-6 sm:py-4",
        className,
      )}
      {...props}
    />
  )
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold", className)}
      {...props}
    />
  )
}

function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
