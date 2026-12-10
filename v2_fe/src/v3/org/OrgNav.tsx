/// The organisation sub-navigation (the design's `tf-org-nav`), plus an org
/// switcher when you belong to more than one. Agents, Licence and Audit log
/// are honest empty-state pages until their backend exists (#36) — they
/// show each project's real surface instead of inventing org-wide data.
import { Link, useSearchParams } from "react-router-dom"

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"

import type { Org } from "./org-api"

const ORG_NAV = [
  { id: "overview", label: "Overview", href: "/v3/org" },
  { id: "members", label: "Members", href: "/v3/org-members" },
  { id: "agents", label: "Agents", href: "/v3/org-agents" },
  { id: "licence", label: "Licence", href: "/v3/org-licence" },
  { id: "audit", label: "Audit log", href: "/v3/org-audit" },
  { id: "settings", label: "Settings", href: "/v3/org-settings" },
] as const

export type OrgTab = (typeof ORG_NAV)[number]["id"]

export function OrgNav({ active, orgs, current, onChoose }: { active: OrgTab; orgs: Org[] | null; current: number | null; onChoose: (id: number) => void }) {
  const [params] = useSearchParams()
  const keep = params.get("org") ? `?org=${params.get("org")}` : ""
  const items = Object.fromEntries((orgs ?? []).map((o) => [String(o.id), o.personal ? `${o.name} (personal)` : o.name]))
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-2">
      <nav aria-label="Organisation sections" className="flex gap-2 overflow-x-auto">
        {ORG_NAV.map((item) => (
          <Link
            key={item.id}
            to={`${item.href}${keep}`}
            aria-current={active === item.id ? "page" : undefined}
            className={cn(
              "inline-flex shrink-0 items-center rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
              active === item.id ? "bg-accent text-accent-foreground shadow-sm" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            {item.label}
          </Link>
        ))}
      </nav>
      {orgs && orgs.length > 1 && current != null ? (
        <Select items={items} value={String(current)} onValueChange={(v) => v && onChoose(Number(v))}>
          <SelectTrigger className="h-8 w-56" aria-label="Organisation">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(items).map(([id, label]) => (
              <SelectItem key={id} value={id}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
    </div>
  )
}
