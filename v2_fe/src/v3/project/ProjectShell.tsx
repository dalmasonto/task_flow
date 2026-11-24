/// The project settings pages render inside the Settings layout's <Outlet/>
/// (settings/SettingsLayout): ProjectShell is now just their panel.
import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

import { SettingsPanel } from "../settings/SettingsLayout"

export function ProjectShell({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return <SettingsPanel actions={actions}>{children}</SettingsPanel>
}

/// A titled block on these pages.
export function Section({ title, description, children, className }: { title: string; description?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("grid gap-4", className)}>
      <div>
        <h2 className="text-base font-semibold">{title}</h2>
        {description ? <p className="mt-1 text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </section>
  )
}
