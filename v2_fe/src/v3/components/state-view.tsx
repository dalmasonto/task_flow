/// One look for every "nothing to show here" moment (#1510): an icon, a title
/// that says what the state is, a line that says why or what to do, and at
/// most one action. Empty, no-match, error and pick-something states all use
/// it, so they read the same on every page.
import type { ReactNode } from "react"
import { AlertTriangleIcon, type LucideIcon } from "lucide-react"

import { cn } from "@/lib/utils"

export function StateView({
  icon: Icon,
  title,
  description,
  action,
  tone = "neutral",
  size = "md",
  className,
  children,
}: {
  icon?: LucideIcon
  title: string
  description?: ReactNode
  /// A button or link; keep it to one.
  action?: ReactNode
  /// "error" tints the icon and announces itself to screen readers.
  tone?: "neutral" | "error"
  /// "sm" for a list column or a card, "md" for a pane, "lg" for a whole page.
  size?: "sm" | "md" | "lg"
  className?: string
  /// Extra content under the action (a copyable prompt, say).
  children?: ReactNode
}) {
  const Glyph = Icon ?? (tone === "error" ? AlertTriangleIcon : null)
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn("flex w-full flex-col items-center justify-center text-center", size === "sm" ? "gap-2 px-4 py-8" : size === "lg" ? "gap-3 px-6 py-16" : "gap-3 px-6 py-12", className)}
    >
      {Glyph ? (
        <span
          aria-hidden
          className={cn(
            "flex shrink-0 items-center justify-center rounded-xl",
            size === "sm" ? "size-9" : size === "lg" ? "size-14" : "size-11",
            tone === "error" ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground",
          )}
        >
          <Glyph className={size === "sm" ? "size-4" : size === "lg" ? "size-7" : "size-5"} />
        </span>
      ) : null}
      <p className={cn("font-medium text-balance", size === "lg" ? "text-lg font-semibold" : "text-sm")}>{title}</p>
      {description ? <p className={cn("max-w-sm text-pretty text-muted-foreground", size === "sm" ? "text-xs" : "text-sm")}>{description}</p> : null}
      {action ? <div className="mt-1 flex flex-wrap items-center justify-center gap-2">{action}</div> : null}
      {children ? <div className="mt-2 w-full max-w-md text-left">{children}</div> : null}
    </div>
  )
}
