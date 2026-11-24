/// One Settings area for the project and your account: a grouped nav on the
/// left (the same active style as the app sidebar: accent fill, primary icon,
/// a bar on the left edge) and the page in an <Outlet/> on the right. Pages
/// render their own panel (SettingsPanel) inside it, never the app shell.
import { useMemo, type ReactNode } from "react"
import { NavLink, Outlet, useLocation } from "react-router-dom"
import {
  BellIcon,
  CableIcon,
  FileTextIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  KanbanIcon,
  MailIcon,
  ServerIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  UserIcon,
  type LucideIcon,
} from "lucide-react"

import { fetchMyInvites } from "@/lib/taskflow-api"
import { cn } from "@/lib/utils"

import { useLoad } from "../lib/use-load"
import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"

type Item = { to: string; label: string; icon: LucideIcon; badge?: "invites" }

const ROW = "group relative flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm whitespace-nowrap transition-colors"
const IDLE = "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
const ACTIVE = "bg-accent font-medium text-accent-foreground before:absolute before:inset-y-1.5 before:-left-2 before:w-1 before:rounded-full before:bg-primary before:content-['']"

function groups(project: string): { label: string; items: Item[] }[] {
  return [
    {
      label: project,
      items: [
        { to: "/v3/project/settings", label: "General", icon: SlidersHorizontalIcon },
        { to: "/v3/project/instructions", label: "Agent instructions", icon: FileTextIcon },
        { to: "/v3/project/workflow", label: "Workflow", icon: KanbanIcon },
        { to: "/v3/project/repos", label: "Repositories", icon: GitBranchIcon },
        { to: "/v3/project/github", label: "GitHub", icon: GitPullRequestIcon },
        { to: "/v3/project/endpoints", label: "Environments", icon: ServerIcon },
      ],
    },
    {
      label: "Your account",
      items: [
        { to: "/v3/account/profile", label: "Profile", icon: UserIcon },
        { to: "/v3/account/settings", label: "Preferences", icon: BellIcon },
        { to: "/v3/account/connections", label: "Connections", icon: CableIcon },
        { to: "/v3/account/security", label: "Security", icon: ShieldIcon },
        { to: "/v3/account/invitations", label: "Invitations", icon: MailIcon, badge: "invites" },
      ],
    },
  ]
}

export function SettingsLayout() {
  const { live, activeProject } = useWorkspace()
  const project = live?.project.name ?? activeProject?.name ?? "Project"
  const nav = useMemo(() => groups(project), [project])
  const invites = useLoad("settings-invite-count", () => fetchMyInvites())
  const inviteCount = invites.data?.filter((i) => i.status === "pending").length ?? 0
  return (
    <V3Shell title="Settings" width="max-w-5xl">
      <p className="-mt-3 mb-6 text-sm text-muted-foreground">Project settings apply to everyone in {project}; account settings are yours alone.</p>
      <div className="grid gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
        <nav aria-label="Settings sections" className="h-fit rounded-xl border border-border bg-card p-3 lg:sticky lg:top-0">
          <div className="flex gap-4 overflow-x-auto lg:flex-col lg:overflow-visible">
            {nav.map((g) => (
              <div key={g.label} className="flex shrink-0 flex-col gap-0.5">
                <h2 className="truncate px-2.5 pt-1 pb-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">{g.label}</h2>
                {g.items.map((item) => (
                  <NavLink key={item.to} to={item.to} className={({ isActive }) => cn(ROW, isActive ? ACTIVE : IDLE)}>
                    {({ isActive }) => (
                      <>
                        <item.icon className={cn("size-4", isActive ? "text-primary" : "text-muted-foreground group-hover:text-foreground")} />
                        <span>{item.label}</span>
                        {item.badge === "invites" && inviteCount ? <span className="ml-auto rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums">{inviteCount}</span> : null}
                      </>
                    )}
                  </NavLink>
                ))}
              </div>
            ))}
          </div>
        </nav>
        <div className="min-w-0">
          <Outlet />
        </div>
      </div>
    </V3Shell>
  )
}

/// The page side of the layout: titled after the active nav item, with the
/// page's own actions beside the title.
export function SettingsPanel({ actions, children }: { actions?: ReactNode; children: ReactNode }) {
  const { pathname } = useLocation()
  const { live, activeProject } = useWorkspace()
  const title = groups(live?.project.name ?? activeProject?.name ?? "")
    .flatMap((g) => g.items)
    .find((i) => pathname === i.to || pathname.startsWith(`${i.to}/`))?.label
  return (
    // No outer card: the pages' own sections are the cards (no card-in-card).
    <section>
      <header className="mb-4 flex min-h-9 flex-wrap items-center gap-3">
        <h2 className="min-w-0 flex-1 text-lg font-semibold">{title ?? "Settings"}</h2>
        {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
      </header>
      {children}
    </section>
  )
}
