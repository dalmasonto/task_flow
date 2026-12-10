/// The v3 sidebar's navigation, from the design's `tf-shell` (docs/v3-design/
/// components/tf-shell.js), in its order. Only surfaces that exist are listed,
/// so the shell never links to something that isn't there.
import {
  ActivityIcon,
  CheckCheckIcon,
  DatabaseIcon,
  HouseIcon,
  ImageIcon,
  KanbanIcon,
  KeyRoundIcon,
  LayoutDashboardIcon,
  MessagesSquareIcon,
  PaletteIcon,
  ScaleIcon,
  ServerIcon,
  SettingsIcon,
  UserPlusIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react"

export type NavCount = "pendingReviews" | "pendingInvites" | "designUnread" | "onlineAgents" | "inbox" | "chat" | "decisions"

export type NavItem = {
  id: string
  label: string
  icon: LucideIcon
  href: string
  /// Which workspace count drives the badge, if any.
  count?: NavCount
  /// A live dot (agents running) instead of a plain count.
  live?: boolean
  /// Reachable from the palette but not drawn in the sidebar (the design's
  /// sidebar has no Home; the page is still there).
  paletteOnly?: boolean
}

export type NavGroup = {
  title: string
  collapsible?: boolean
  /// Pinned to the sidebar's bottom, above the account menu, outside the scroll.
  pinned?: boolean
  items: NavItem[]
}

export const V3_NAV: NavGroup[] = [
  {
    title: "Work",
    items: [
      { id: "home", label: "Home", icon: HouseIcon, href: "/v3/home", paletteOnly: true },
      // Overview and Usage are one Dashboard (tabs inside it).
      { id: "dashboard", label: "Dashboard", icon: LayoutDashboardIcon, href: "/v3/dashboard" },
      { id: "board", label: "Board", icon: KanbanIcon, href: "/v3/board" },
      { id: "chat", label: "Chat", icon: MessagesSquareIcon, href: "/v3/chat", count: "chat" },
      { id: "reviews", label: "Reviews", icon: CheckCheckIcon, href: "/v3/reviews", count: "pendingReviews" },
    ],
  },
  {
    // The project's own tools that people open daily.
    title: "Project",
    items: [
      { id: "design", label: "Design", icon: PaletteIcon, href: "/v3/design", count: "designUnread" },
      { id: "database", label: "Database", icon: DatabaseIcon, href: "/v3/database" },
      // Agents are added and keyed here (the old Agents page is gone).
      { id: "api", label: "Agents & keys", icon: KeyRoundIcon, href: "/v3/api-keys" },
      // #1491: one added link in the existing group; arrangement unchanged.
      { id: "remote", label: "Remote machines", icon: ServerIcon, href: "/v3/remote" },
    ],
  },
  // Organisation (#1111) is on hold (Dalmas, 2026-12-06): agents join projects
  // only, and a self-hosted server already plays the org's part. The pages and
  // routes stay (/v3/org*), just unlinked. Restore this group to bring it back.
  // {
  //   title: "Organisation",
  //   items: [{ id: "org", label: "Organisation", icon: Building2Icon, href: "/v3/org" }],
  // },
  {
    // Pinned above the account menu, outside the scroll (like Jupiter's
    // "Your data"): reachable from anywhere, out of the way of daily work.
    title: "More",
    pinned: true,
    items: [
      { id: "decisions", label: "Decisions", icon: ScaleIcon, href: "/v3/decisions", count: "decisions" },
      { id: "activity", label: "Activity", icon: ActivityIcon, href: "/v3/activity" },
      { id: "toolbox", label: "Toolbox", icon: WrenchIcon, href: "/v3/toolbox" },
      { id: "media", label: "Media", icon: ImageIcon, href: "/v3/media" },
      { id: "invites", label: "Invites", icon: UserPlusIcon, href: "/v3/invites", count: "pendingInvites" },
      { id: "settings", label: "Settings", icon: SettingsIcon, href: "/v3/project/settings" },
    ],
  },
]

/// The nav item a pathname belongs to (longest href prefix wins).
export function activeNavId(pathname: string): string | null {
  let best: NavItem | null = null
  for (const item of V3_NAV.flatMap((g) => g.items)) {
    const hit = pathname === item.href || pathname.startsWith(`${item.href}/`)
    if (hit && (!best || item.href.length > best.href.length)) best = item
  }
  if (!best && pathname.startsWith("/v3/agents")) return "api"
  if (!best && (pathname.startsWith("/v3/tasks") || pathname.startsWith("/v3/sessions"))) return "board"
  if (!best && (pathname === "/v3/project" || pathname.startsWith("/v3/project/"))) return "settings"
  if (!best && pathname.startsWith("/v3/org")) return "org"
  return best?.id ?? null
}

/// The v2 page that still serves a v3 route that isn't ported yet.
export const V2_FALLBACK: Record<string, string> = {
  dashboard: "/dashboard/overview",
  board: "/dashboard/board",
  chat: "/dashboard/agents",
  reviews: "/dashboard/reviews",
  activity: "/dashboard/activity",
  design: "/dashboard/design",
  toolbox: "/dashboard/toolbox",
  media: "/dashboard/media",
  invites: "/dashboard/invites",
  api: "/dashboard/api",
  settings: "/dashboard/api",
}
