import * as React from "react"
import { Tabs as TabsPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

function Tabs({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return <TabsPrimitive.Root data-slot="tabs" className={cn("flex flex-col gap-2", className)} {...props} />
}

// "nav" is the app's top navigation: the selected place is tinted with the wayfinding colour and
// keyboard focus is a stronger tint of it, without a border. "default" stays neutral (in-page tabs).
type TabsVariant = "default" | "nav"
const TabsVariantContext = React.createContext<TabsVariant>("default")

// The selected tab is marked by one pill that slides between the triggers.
function TabsList({
  className,
  children,
  variant = "default",
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List> & { variant?: TabsVariant }) {
  const ref = React.useRef<HTMLDivElement>(null)
  const [pill, setPill] = React.useState<{ x: number; w: number } | null>(null)
  React.useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => {
      const a = el.querySelector<HTMLElement>('[data-slot="tabs-trigger"][data-state="active"]')
      const next = a && a.offsetWidth ? { x: a.offsetLeft, w: a.offsetWidth } : null
      setPill((p) => (p?.x === next?.x && p?.w === next?.w ? p : next))
    }
    measure()
    const mo = new MutationObserver(measure)
    mo.observe(el, { attributes: true, subtree: true, attributeFilter: ["data-state"] })
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    el.querySelectorAll('[data-slot="tabs-trigger"]').forEach((t) => ro.observe(t))
    return () => {
      mo.disconnect()
      ro.disconnect()
    }
  }, [])
  return (
    <TabsPrimitive.List
      ref={ref}
      data-slot="tabs-list"
      data-variant={variant}
      className={cn(
        "relative inline-flex h-9 w-fit items-center justify-center rounded-lg bg-muted p-[3px] text-muted-foreground",
        className,
      )}
      {...props}
    >
      {pill && (
        <span
          aria-hidden
          data-slot="tabs-indicator"
          className={cn(
            "pointer-events-none absolute top-[3px] bottom-[3px] left-0 rounded-md transition-[transform,width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
            variant === "nav"
              ? "bg-nav-soft"
              : "bg-background shadow-sm dark:border dark:border-input dark:bg-input/30",
          )}
          style={{ transform: `translateX(${pill.x}px)`, width: pill.w }}
        />
      )}
      <TabsVariantContext.Provider value={variant}>{children}</TabsVariantContext.Provider>
    </TabsPrimitive.List>
  )
}

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  const variant = React.useContext(TabsVariantContext)
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        "relative z-10 inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 rounded-md border border-transparent px-2 py-1 text-sm font-medium whitespace-nowrap text-muted-foreground transition-[color,background-color,transform] duration-150 ease-out hover:text-foreground active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        variant === "nav"
          ? "outline-none hover:bg-nav-soft/50 focus-visible:bg-nav focus-visible:!text-nav-foreground data-[state=active]:text-nav-text [&:focus-visible_svg]:!text-nav-foreground [&[data-state=active]_svg]:text-nav"
          : "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring data-[state=active]:text-foreground",
        className,
      )}
      {...props}
    />
  )
}

// Every panel here has its own controls to tab to, so the panel itself is not a stop on the way.
function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      tabIndex={-1}
      className={cn(
        "flex-1 outline-none data-[state=active]:animate-in data-[state=active]:duration-300 data-[state=active]:ease-out data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1",
        className,
      )}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsContent }
