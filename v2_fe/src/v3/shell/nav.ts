/// The v3 sidebar's navigation, from the design's `tf-shell` (docs/v3-design/
/// components/tf-shell.js), in its order. Only surfaces that exist are listed,
/// so the shell never links to something that isn't there.
import {
  ActivityIcon,
  CalendarClockIcon,
  CheckCheckIcon,
  CompassIcon,
  DatabaseIcon,
  GaugeIcon,
  HouseIcon,
  ImageIcon,
  KanbanIcon,
  KeyRoundIcon,
  LayoutDashboardIcon,
  MessagesSquareIcon,
  PaletteIcon,
  ScaleIcon,
  ShieldAlertIcon,
  SparklesIcon,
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
      { id: "home", label: "Home", icon: HouseIcon, href: "/home", paletteOnly: true },
      // Overview and Usage are one Dashboard (tabs inside it).
      { id: "dashboard", label: "Dashboard", icon: LayoutDashboardIcon, href: "/dashboard" },
      { id: "board", label: "Board", icon: KanbanIcon, href: "/board" },
      { id: "chat", label: "Chat", icon: MessagesSquareIcon, href: "/chat", count: "chat" },
      { id: "calendar", label: "Calendar", icon: CalendarClockIcon, href: "/calendar" },
      { id: "tracks", label: "Tracks", icon: CompassIcon, href: "/tracks" },
      { id: "verdicts", label: "Verdicts", icon: ShieldAlertIcon, href: "/verdicts" },
      { id: "account-skills", label: "My skills", icon: SparklesIcon, href: "/account/skills", paletteOnly: true },
      { id: "public-skills", label: "Public skills", icon: SparklesIcon, href: "/skills", paletteOnly: true },
      { id: "reviews", label: "Reviews", icon: CheckCheckIcon, href: "/reviews", count: "pendingReviews" },
    ],
  },
  {
    // The project's own tools that people open daily.
    title: "Project",
    items: [
      { id: "design", label: "Design", icon: PaletteIcon, href: "/design", count: "designUnread" },
      { id: "database", label: "Database", icon: DatabaseIcon, href: "/database" },
      // Agents are added and keyed here (the old Agents page is gone).
      { id: "api", label: "Agents & keys", icon: KeyRoundIcon, href: "/api-keys" },
      { id: "hosts", label: "Host runners", icon: ServerIcon, href: "/hosts" },
      // #1506: Remote machines lives in Settings now; the palette still finds it.
      { id: "remote", label: "Remote machines", icon: ServerIcon, href: "/project/remote", paletteOnly: true },
    ],
  },
  // Organisation (#1111) is on hold (Dalmas, 2026-12-06): agents join projects
  // only, and a self-hosted server already plays the org's part. The pages and
  // routes stay (/org*), just unlinked. Restore this group to bring it back.
  // {
  //   title: "Organisation",
  //   items: [{ id: "org", label: "Organisation", icon: Building2Icon, href: "/org" }],
  // },
  {
    // Pinned above the account menu, outside the scroll (like Jupiter's
    // "Your data"): reachable from anywhere, out of the way of daily work.
    title: "More",
    pinned: true,
    items: [
      { id: "decisions", label: "Decisions", icon: ScaleIcon, href: "/decisions", count: "decisions" },
      { id: "activity", label: "Activity", icon: ActivityIcon, href: "/activity" },
      { id: "toolbox", label: "Toolbox", icon: WrenchIcon, href: "/toolbox" },
      { id: "benchmarks", label: "Benchmarks", icon: GaugeIcon, href: "/benchmarks" },
      { id: "media", label: "Media", icon: ImageIcon, href: "/media" },
      { id: "invites", label: "Invites", icon: UserPlusIcon, href: "/project/invites", count: "pendingInvites" },
      { id: "settings", label: "Settings", icon: SettingsIcon, href: "/project/settings" },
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
  // #1506: Remote machines is a Settings page now.
  if (best?.id === "remote") return "settings"
  if (!best && pathname.startsWith("/agents")) return "api"
  if (!best && (pathname.startsWith("/tasks") || pathname.startsWith("/sessions"))) return "board"
  if (!best && (pathname === "/project" || pathname.startsWith("/project/"))) return "settings"
  if (!best && pathname.startsWith("/org")) return "org"
  return best?.id ?? null
}
