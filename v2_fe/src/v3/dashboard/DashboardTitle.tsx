/// Overview and Usage are one Dashboard: this is its title, with the two as
/// tabs in the top bar (each stays its own route, so links and Back still work).
import { Link } from "react-router-dom"

import { cn } from "@/lib/utils"

const TABS = [
  { id: "overview", label: "Overview", to: "/v3/dashboard" },
  { id: "usage", label: "Usage", to: "/v3/dashboard/usage" },
] as const

export function DashboardTitle({ tab }: { tab: (typeof TABS)[number]["id"] }) {
  return (
    <span className="flex items-center gap-3">
      <span>Dashboard</span>
      <span role="tablist" aria-label="Dashboard" className="inline-flex rounded-md bg-muted p-0.5 text-sm font-normal">
        {TABS.map((t) => (
          <Link
            key={t.id}
            to={t.to}
            role="tab"
            aria-selected={t.id === tab}
            className={cn("rounded px-2.5 py-0.5", t.id === tab ? "bg-background font-medium text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}
          >
            {t.label}
          </Link>
        ))}
      </span>
    </span>
  )
}
