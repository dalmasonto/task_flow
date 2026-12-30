/// v3 routing rules, kept pure so they can be tested without rendering App.
///
/// Design: docs/superpowers/specs/2026-11-08-v3-ui-upgrade-design.md, "Routing".

export const V3_HOME = "/board"
export const V3_LOGIN = "/login"

/// Pages that render without a session. Every other path is the app.
const V3_PUBLIC = new Set(["/", "/login", "/signup", "/forgot-password", "/reset-password", "/pricing", "/server"])
const V3_PUBLIC_PREFIXES = ["/confirm-password", "/docs", "/skills"]

export type V3RouteKind = "public" | "app"

/// Does `path` (no trailing slash) need a session?
export function v3RouteKind(path: string): V3RouteKind {
  if (V3_PUBLIC.has(path) || V3_PUBLIC_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) return "public"
  return "app"
}

/// The SECTION a path belongs to, its first segment: `/chat/channel-7` →
/// `/chat`. Keys that must survive moving between rooms or tasks inside one
/// page (error boundary, sidebar summary refetch, the content fade) use this.
export function sectionOf(pathname: string): string {
  return `/${pathname.split("/")[1] ?? ""}`
}

/// v2's dashboard pages and where each lives now (keyed by the segment after
/// /dashboard/). v2's conversations became chat; its API page, API keys.
const V2_DASHBOARD: Record<string, string> = {
  board: "/board",
  agents: "/chat",
  reviews: "/reviews",
  activity: "/activity",
  history: "/activity",
  invites: "/project/invites",
  api: "/api-keys",
  settings: "/api-keys",
  design: "/design",
  media: "/media",
  toolbox: "/toolbox",
  overview: "/dashboard",
}

/// Old addresses that still circulate in bookmarks, messages and agent notes:
/// the /v3 preview prefix (the app moved to the root once v2 was removed) and
/// v2's /dashboard/* pages. Returns where `path` lives now, or null when it is
/// already current. Only the path changes; callers keep the query and hash.
export function legacyRedirect(path: string): string | null {
  if (path === "/v3") return "/"
  if (path.startsWith("/v3/")) return path.slice(3)
  const v2 = /^\/dashboard\/([^/]+)(?:\/(.*))?$/.exec(path)
  if (v2) {
    const [, page, rest] = v2
    // /dashboard/usage is v3's own (the overview's usage tab).
    if (page === "usage") return null
    if (page === "api" && rest === "new") return "/api-keys/new"
    return V2_DASHBOARD[page] ?? "/dashboard"
  }
  return null
}

/// The v2 route whose data a v3 route needs. App's slice gates (live-slices.ts)
/// key on v2 paths, so v3 maps onto them instead of growing its own loaders.
const GATE_MAP: [prefix: string, v2: string | string[]][] = [
  ["/board", "/dashboard/board"],
  ["/tasks", "/dashboard/board"],
  ["/sessions", "/dashboard/board"],
  ["/reviews", "/dashboard/reviews"],
  // Chat also needs presence (sessions): who is online, and the agent
  // terminal that an agent DM can open in place of the conversation.
  ["/chat", ["/dashboard/agents", "/dashboard/api"]],
  // Agents pages need presence (sessions), settings (keys) and the board
  // (what each agent is working on); chat/terminal come from the mount flag.
  ["/agents", ["/dashboard/api", "/dashboard/board"]],
  // Overview: presence (who is working) and the board (totals, their tasks).
  ["/dashboard", ["/dashboard/api", "/dashboard/board"]],
  ["/design", "/dashboard/design"],
  // Adding an agent (/api-keys/new) shows what each is working on.
  ["/api-keys", ["/dashboard/api", "/dashboard/board"]],
  // Media names the room each file was shared in. The design gate loads the
  // channel list alone (2 queries, not the 6 of the chat slice).
  ["/media", "/dashboard/design"],
  // Workflow shows each column's task total (the board slice); listed before
  // /project because the first matching prefix wins.
  ["/project/workflow", ["/dashboard/api", "/dashboard/board"]],
  ["/project", "/dashboard/api"],
  // Onboarding watches agents connect (presence lives with the API page's
  // slices); its chat/terminal slices come from setChatSurfaceMounted.
  ["/onboarding", "/dashboard/api"],
]

/// Every v2 gate path a v3 route needs (most need one; some, like the agents
/// pages, draw on several slices). Non-v3 paths pass through unchanged.
export function v3GatePaths(pathname: string): string[] {
  const hit = GATE_MAP.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`))
  const paths = hit ? (Array.isArray(hit[1]) ? hit[1] : [hit[1]]) : [pathname]
  // The sidebar lists Rooms and Direct messages on every app page (tf-shell),
  // so every app route also takes the channel list: the design gate's
  // `chatChannels`, 2 queries, not the chat slice's 6.
  if (v3RouteKind(pathname) !== "app" || paths.includes(SIDEBAR_GATE)) return paths
  return [...paths, SIDEBAR_GATE]
}

const SIDEBAR_GATE = "/dashboard/design"

export function v3GatePath(pathname: string): string {
  return v3GatePaths(pathname)[0]
}

/// Where to go after login. Only same-app paths are honoured, so `?next=` can't
/// be used as an open redirect (`//evil.com` and `https://…` fall back).
export function safeNextPath(next: string | null, fallback: string): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return fallback
  return next
}

