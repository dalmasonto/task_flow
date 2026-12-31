/// The v3 app shell: sidebar, top bar and ⌘K palette, from the design's
/// `tf-shell`. Built only from shadcn primitives; every number in it is live
/// workspace data, never a placeholder.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { Link, useLocation, useNavigate } from "react-router-dom"
import { BotIcon, ChevronDownIcon, GlobeIcon, MoonIcon, PinIcon, SunIcon, PanelLeftIcon, ChevronRightIcon, ChevronsUpDownIcon, HashIcon, LogOutIcon, MessageSquareIcon, PlusIcon, SearchIcon, ServerIcon, SettingsIcon, TerminalIcon, UserIcon, BellIcon, MailIcon } from "lucide-react"
import { RoomIcon, type RoomLook } from "../chat/room-icon"
import { sectionOf } from "@/v3/routes"
import { useMyInviteCount } from "./my-invites"

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Kbd } from "@/components/ui/kbd"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar"
import { API_BASE_URL, BUILD_API_BASE_URL } from "@/lib/auth-api"
import { serverLabel } from "@/lib/server-choice"
import { initialsFor } from "@/lib/user-display"
import { cn } from "@/lib/utils"

import { ActorAvatar } from "../components/actor-avatar"
import { DetailSheetHost } from "../components/DetailSheet"
import { useDetail } from "../lib/use-detail"
import { DEFAULT_NAME } from "../auth/server-defaults"
import { V3_LOGIN } from "../routes"
import { useWorkspace, type V3Workspace } from "../workspace"
import { CommandPalette } from "./CommandPalette"
import { activeNavId, V3_NAV, type NavItem } from "./nav"
import { ProjectSwitcher } from "./ProjectSwitcher"
import { usePinnedProjects } from "./project-pins"
import { badgeText, type LiveAgent, type SidebarChat, type UnreadRow } from "./sidebar-logic"
import { useSidebarData } from "./use-sidebar-data"
import { OfflineBanner } from "../system/OfflineBanner"
import { WaitingAlert } from "./WaitingAlert"
import { WaitingBanner } from "./WaitingBanner"
import { useScrollMemory } from "./use-scroll-memory"
import { AvatarProvider } from "../lib/avatars"
import { useAvatars } from "../lib/avatar-context"
import { toggleTheme, useIsDark } from "./theme-action"

/// tf-shell's group labels: sentence case, muted, not the primitive's small caps.
const LABEL = "text-xs font-medium normal-case text-muted-foreground"

/// A mention badge stays primary even on the active (selected) item, whose
/// own badge style would otherwise win.
const MENTION = "rounded-full bg-primary px-1.5 text-primary-foreground ring-0 peer-data-active/menu-button:bg-primary peer-data-active/menu-button:text-primary-foreground"

/// tf-shell's rows: 32px, rounded-md, a quiet active state (no ring, medium
/// weight). The shared primitive is v2's too, so v3 overrides it here.
const ITEM = "h-8 rounded-lg data-active:font-medium data-active:ring-0 data-active:overflow-visible data-active:before:absolute data-active:before:inset-y-1.5 data-active:before:-left-2 data-active:before:w-1 data-active:before:rounded-full data-active:before:bg-sidebar-primary data-active:before:content-[''] [&>svg]:text-muted-foreground data-active:[&>svg]:text-sidebar-primary group-data-[collapsible=icon]:data-active:before:hidden"

/// tf-shell's count pill: flat, no ring, vertically centred on a 32px row.
const BADGE = "top-1.5! rounded-full bg-muted px-1.5 font-medium text-foreground ring-0 peer-data-active/menu-button:bg-muted"

type NavCounts = V3Workspace["counts"] & { inbox: number; chat: number; decisions: number }

function NavLink({ item, active, counts, mention }: { item: NavItem; active: boolean; counts: NavCounts; mention: boolean }) {
  const n = item.count ? counts[item.count] : 0
  const Icon = item.icon
  const at = item.id === "chat" && mention
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={active} tooltip={item.label} className={ITEM} render={<Link to={item.href} />}>
        <Icon />
        <span>{item.label}</span>
      </SidebarMenuButton>
      {n > 0 ? (
        <SidebarMenuBadge
          className={cn(BADGE, item.live && "gap-1 bg-transparent text-muted-foreground peer-data-active/menu-button:bg-transparent", at && MENTION)}
          aria-label={at ? `${n} unread, you are mentioned` : undefined}
        >
          {item.live ? <span className="size-1.5 rounded-full bg-running" aria-hidden /> : null}
          {at ? "@" : null}
          {badgeText(n)}
        </SidebarMenuBadge>
      ) : null}
    </SidebarMenuItem>
  )
}

function readSectionOpen(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key)
    return v == null ? fallback : v === "1"
  } catch {
    return fallback
  }
}

/// A titled sidebar section that folds, like the design's `<details class="tf-sec">`.
/// Sections are labels-only, so rail mode hides them.
function Section({ title, count, action, startClosed = false, children }: { title: string; count?: string; action?: { label: string; to: string }; /** #1506: folded until opened; the choice is remembered. */ startClosed?: boolean; children: ReactNode }) {
  const key = `taskflow:sidebar-section:${title}`
  const [open, setOpen] = useState(() => readSectionOpen(key, !startClosed))
  const toggle = (o: boolean) => {
    setOpen(o)
    try {
      localStorage.setItem(key, o ? "1" : "0")
    } catch {
      // Private mode: it just isn't remembered.
    }
  }
  return (
    <Collapsible open={open} onOpenChange={toggle} className="group/section group-data-[collapsible=icon]:hidden">
      <SidebarGroup className="relative pt-3 pb-1">
        <div className="flex h-8 items-center pr-1">
          <SidebarGroupLabel render={<CollapsibleTrigger />} className={cn(LABEL, "h-8 flex-1 gap-1")}>
            <ChevronRightIcon className="transition-transform group-data-[open]/section:rotate-90" />
            {title}
            {count ? <span className="ml-1 tabular-nums group-data-[open]/section:hidden">{count}</span> : null}
          </SidebarGroupLabel>
          {action ? (
            <Button variant="ghost" size="icon-sm" className="size-7 text-muted-foreground" title={action.label} aria-label={action.label} nativeButton={false} render={<Link to={action.to} />}>
              <PlusIcon />
            </Button>
          ) : null}
        </div>
        <CollapsibleContent>
          <SidebarGroupContent className="pt-1">{children}</SidebarGroupContent>
        </CollapsibleContent>
      </SidebarGroup>
    </Collapsible>
  )
}

const LIVE_SHOWN = 3
const CHATS_SHOWN = 8
const UNREAD_SHOWN = 12

function LiveNow({ agents }: { agents: LiveAgent[] }) {
  // #1506: an agent opens in the sheet (terminal + settings) over the page
  // you are on, not on a page of its own.
  const detail = useDetail()
  if (!agents.length) return null
  const shown = agents.slice(0, LIVE_SHOWN)
  const rest = agents.slice(LIVE_SHOWN)
  return (
    <Section title="Live now" count={String(agents.length)}>
      <SidebarMenu>
        {shown.map((a) => (
          <SidebarMenuItem key={a.id}>
            <SidebarMenuButton size="lg" className="h-auto py-1.5" render={<Link to={detail.href({ kind: "terminal", agent: a.id })} />} title={`${a.name}, ${a.doing}. Open its terminal`}>
              <ActorAvatar model={a.model} name={a.name} status={a.doing === "Online" ? "idle" : "running"} size="sm" />
              <span className="grid min-w-0 flex-1 leading-tight">
                <span className="truncate text-sm font-medium">{a.name}</span>
                <span className="truncate text-xs text-muted-foreground">{a.doing}</span>
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
        {rest.length ? (
          <SidebarMenuItem>
            <SidebarMenuButton size="sm" className="text-xs text-muted-foreground" render={<Link to="/api-keys" />}>
              <span className="flex -space-x-1">
                {rest.slice(0, 4).map((a) => (
                  <ActorAvatar key={a.id} model={a.model} name={a.name} size="xs" />
                ))}
              </span>
              {rest.length} more online
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
    </Section>
  )
}

function ChatBadge({ row }: { row: SidebarChat }) {
  if (row.unread <= 0) return null
  const at = row.mentions > 0
  return (
    <SidebarMenuBadge
      // #1518: unread counts are primary-on-white everywhere in the sidebar.
      className={cn(BADGE, MENTION)}
      aria-label={`${row.unread} unread${at ? ", you are mentioned" : ""}`}
    >
      {at ? "@" : null}
      {badgeText(row.unread)}
    </SidebarMenuBadge>
  )
}

/// #1518: every room or DM holding unread, in ANY of my projects, at the
/// bottom of the sidebar. Picking one switches to its project and opens it,
/// so nothing waits unseen in a project that isn't on screen.
function UnreadEverywhere({ rows }: { rows: UnreadRow[] }) {
  const { chooseProject } = useWorkspace()
  const navigate = useNavigate()
  if (!rows.length) return null
  const total = rows.reduce((n, r) => n + r.unread, 0)
  const go = (r: UnreadRow) => {
    if (!r.current) chooseProject(String(r.project))
    navigate(`/chat?channel=${r.channel}`)
  }
  return (
    <Section title="Unread" count={badgeText(total)}>
      <SidebarMenu>
        {rows.slice(0, UNREAD_SHOWN).map((r) => (
          <SidebarMenuItem key={r.key}>
            <SidebarMenuButton onClick={() => go(r)} className={cn(ITEM, "h-auto min-h-8 py-1 font-medium")} title={`${r.title}, ${r.projectName}: ${r.unread} unread`}>
              {r.dm ? <ActorAvatar name={r.title} size="xs" /> : <HashIcon className="size-4" />}
              <span className="grid min-w-0 leading-tight">
                <span className="truncate">{r.title}</span>
                {r.current ? null : <span className="truncate text-xs font-normal text-muted-foreground">{r.projectName}</span>}
              </span>
            </SidebarMenuButton>
            <SidebarMenuBadge className={cn(BADGE, MENTION)} aria-label={`${r.unread} unread${r.mentions ? ", you are mentioned" : ""}`}>
              {r.mentions ? "@" : null}
              {badgeText(r.unread)}
            </SidebarMenuBadge>
          </SidebarMenuItem>
        ))}
        {rows.length > UNREAD_SHOWN ? (
          <SidebarMenuItem>
            <SidebarMenuButton size="sm" className="text-xs text-muted-foreground" render={<Link to="/chat" />}>
              {rows.length - UNREAD_SHOWN} more with unread
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
    </Section>
  )
}

function ChatSection({ title, rows, pathname, action, startClosed }: { title: string; rows: SidebarChat[]; pathname: string; action?: { label: string; to: string }; startClosed?: boolean }) {
  // Already in a conversation: open the panel there instead of jumping rooms.
  if (action && pathname.startsWith("/chat/")) action = { ...action, to: `${pathname}${action.to.slice(action.to.indexOf("?"))}` }
  if (!rows.length) return null
  const unread = rows.filter((r) => r.unread > 0).length
  // Unread first so nothing waiting falls below the fold, then the list's order.
  const ordered = [...rows].sort((a, b) => Number(b.unread > 0) - Number(a.unread > 0))
  const shown = ordered.slice(0, CHATS_SHOWN)
  return (
    <Section title={title} count={unread ? `${unread} unread` : String(rows.length)} action={action} startClosed={startClosed}>
      <SidebarMenu>
        {shown.map((r) => (
          <SidebarMenuItem key={r.id}>
            <SidebarMenuButton isActive={pathname === r.href} render={<Link to={r.href} />} className={cn(ITEM, r.unread ? "font-medium" : "text-sidebar-foreground/75")}>
              {r.dm ? <ActorAvatar model={r.agentModel} name={r.title} status={r.agentId != null ? (r.online ? "running" : "offline") : undefined} size="xs" /> : <RoomIcon room={r.room as RoomLook | null} isDb={r.isDb} className="size-4 rounded-sm bg-transparent" />}
              <span>{r.title}</span>
            </SidebarMenuButton>
            <ChatBadge row={r} />
          </SidebarMenuItem>
        ))}
        {ordered.length > CHATS_SHOWN ? (
          <SidebarMenuItem>
            <SidebarMenuButton size="sm" className="text-xs text-muted-foreground" render={<Link to="/chat" />}>
              All {ordered.length} in Chat
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
      </SidebarMenu>
    </Section>
  )
}

/// The header's standing actions: New task (primary), Add agent, and a "+"
/// menu for the rest of what you can start from anywhere.
function HeaderActions() {
  const detail = useDetail()
  const navigate = useNavigate()
  const invites = useMyInviteCount()
  return (
    <>
      {/* Someone invited you to a project: hard to miss, one click to answer. */}
      {invites > 0 ? (
        <Button
          size="icon-sm"
          variant="ghost"
          className="relative"
          aria-label={`${invites} pending ${invites === 1 ? "invitation" : "invitations"}`}
          title={`${invites} pending ${invites === 1 ? "invitation" : "invitations"}`}
          onClick={() => navigate("/account/invitations")}
        >
          <BellIcon />
          <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] leading-none font-semibold text-white tabular-nums ring-2 ring-background">
            {invites > 9 ? "9+" : invites}
          </span>
        </Button>
      ) : null}
      <Button size="sm" onClick={() => detail.open({ kind: "new-task", status: "not_started" })}>
        <PlusIcon />
        <span className="hidden sm:inline">New task</span>
      </Button>
      <Button size="sm" variant="outline" className="hidden md:inline-flex" onClick={() => navigate("/api-keys/new")}>
        <BotIcon />
        Add agent
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label="More to create" title="More to create" />}>
          <ChevronDownIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-52" align="end">
          <DropdownMenuItem onClick={() => navigate("/chat?new=dm")}>
            <MessageSquareIcon />
            New message
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => navigate("/chat?new=room")}>
            <HashIcon />
            New room
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => navigate("/agents/launch")}>
            <TerminalIcon />
            Launch an agent
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

/// Light / dark, top right (saved to the account like Settings does).
function ThemeToggle() {
  const dark = useIsDark()
  return (
    <Button variant="ghost" size="icon-sm" aria-label={dark ? "Switch to light" : "Switch to dark"} title={dark ? "Light theme" : "Dark theme"} onClick={() => void toggleTheme()}>
      {dark ? <SunIcon /> : <MoonIcon />}
    </Button>
  )
}

/// #1190: pin/unpin the ACTIVE project, top right of the top bar. Pinning is
/// additive only — the sidebar's arrangement is the code's, per dalmas; this
/// button and the switcher toggles are the whole surface.
function PinActiveButton() {
  const { activeProject } = useWorkspace()
  const { isPinned, togglePin } = usePinnedProjects()
  if (!activeProject) return null
  const pinned = isPinned(activeProject.id)
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-pressed={pinned}
      aria-label={pinned ? `Unpin ${activeProject.name}` : `Pin ${activeProject.name}`}
      title={pinned ? `Unpin ${activeProject.name}` : `Pin ${activeProject.name} for quick switching`}
      onClick={() => togglePin(activeProject.id)}
      className={pinned ? "text-primary" : undefined}
    >
      <PinIcon className={pinned ? "fill-primary" : undefined} />
    </Button>
  )
}

/// #1190: pinned projects float bottom-left of the content area, stacked, for
/// one-click switching (the active project is excluded — you are in it).
/// Wider screens only: on small screens the top-bar pin + the switcher
/// (pinned first) are the quick way, per the task.
/// Compact top-bar dropdown listing pinned projects for one-click switching.
/// Replaces the old floating bottom-left stack that overlapped chat composers
/// and other bottom inputs. Works cleanly on both small and wide screens.
function PinnedProjectStack() {
  const { projects, activeProject, chooseProject } = useWorkspace()
  const { pinnedIds } = usePinnedProjects()
  const byId = new Map(projects.map((p) => [p.id, p]))
  const shown = pinnedIds.flatMap((id) => {
    const p = byId.get(id)
    return p && p.id !== activeProject?.id ? [p] : []
  })
  if (!shown.length) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5 px-2 text-muted-foreground hover:text-foreground"
            aria-label={`Pinned projects (${shown.length})`}
            title="Switch to a pinned project"
          >
            <PinIcon className="size-3.5 fill-primary text-primary" aria-hidden />
            <span className="hidden text-xs font-medium lg:inline">Pinned</span>
            <span className="text-[11px] tabular-nums">{shown.length}</span>
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="w-56">
        <div className="px-2 py-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Pinned projects
        </div>
        {shown.map((p) => (
          <DropdownMenuItem key={p.id} onClick={() => chooseProject(p.id)} className="gap-2">
            <span
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-semibold text-muted-foreground"
              aria-hidden
            >
              {p.name.trim().charAt(0).toUpperCase() || "?"}
            </span>
            <span className="truncate">{p.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/// Rail mode keeps who is live in view: their avatars under the nav.
function RailAgents({ agents }: { agents: LiveAgent[] }) {
  const detail = useDetail()
  if (!agents.length) return null
  return (
    <SidebarGroup className="hidden group-data-[collapsible=icon]:flex">
      <div className="mx-auto mb-2 h-px w-6 bg-sidebar-border" />
      <div className="flex flex-col items-center gap-2">
        {agents.map((a) => (
          <Link key={a.id} to={detail.href({ kind: "terminal", agent: a.id })} title={`${a.name}, ${a.doing}`} aria-label={`${a.name}, ${a.doing}. Open its terminal`}>
            <ActorAvatar model={a.model} name={a.name} status={a.doing === "Online" ? "idle" : "running"} size="sm" />
          </Link>
        ))}
      </div>
    </SidebarGroup>
  )
}

/// Which server you are signed in to, named as the server picker names it.
const SERVER_NAME = API_BASE_URL === BUILD_API_BASE_URL ? DEFAULT_NAME : serverLabel(API_BASE_URL)

/// tf-shell keeps the collapse toggle in the sidebar's own header, beside the
/// switcher (the top bar's trigger stays for phones, where it opens the sheet).
function RailToggle() {
  const { toggleSidebar, state } = useSidebar()
  const rail = state === "collapsed"
  return (
    <Button variant="ghost" size="icon-sm" className="hidden shrink-0 text-muted-foreground md:inline-flex" onClick={toggleSidebar} aria-pressed={rail} aria-label={rail ? "Expand sidebar" : "Collapse sidebar"} title={`${rail ? "Expand" : "Collapse"} sidebar (Ctrl B)`}>
      <PanelLeftIcon />
    </Button>
  )
}

/// The sidebar's pinned "More" block: above the account menu, always in view,
/// foldable (remembered on this device) for short screens.
function PinnedGroup({ title, children }: { title: string; children: ReactNode }) {
  const key = `v3.sidebar.${title.toLowerCase()}.open`
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(key) !== "0"
    } catch {
      return true
    }
  })
  const toggle = (o: boolean) => {
    setOpen(o)
    try {
      localStorage.setItem(key, o ? "1" : "0")
    } catch {
      /* private mode: this visit only */
    }
  }
  // No border of its own: the sidebar footer it sits in already draws the line
  // above it (two stacked 1px lines read as a double border).
  return (
    <Collapsible open={open} onOpenChange={toggle} className="group/pinned">
      <SidebarGroup className="py-1">
        <SidebarGroupLabel render={<CollapsibleTrigger />} className={cn(LABEL, "gap-1 group-data-[collapsible=icon]:hidden")}>
          <ChevronRightIcon className="transition-transform group-data-[open]/pinned:rotate-90" />
          {title}
        </SidebarGroupLabel>
        <CollapsibleContent>
          <SidebarGroupContent>
            <SidebarMenu>{children}</SidebarMenu>
          </SidebarGroupContent>
        </CollapsibleContent>
      </SidebarGroup>
    </Collapsible>
  )
}

const NO_MEMBERS: { user: number | null; display_name: string }[] = []

function UserMenu() {
  const { currentUser, logout } = useWorkspace()
  const navigate = useNavigate()
  const name = currentUser?.username ?? "…"
  const initials = currentUser ? initialsFor({ username: currentUser.username, email: currentUser.email }) : "…"
  const photos = useAvatars()
  const photo = currentUser ? photos.byUser.get(currentUser.id) : undefined
  const invites = useMyInviteCount()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<SidebarMenuButton size="lg" className="aria-expanded:bg-sidebar-accent" />}>
        <span className="relative">
          <Avatar className="size-8">
            {photo ? <AvatarImage src={photo} alt="" /> : null}
            <AvatarFallback>{initials}</AvatarFallback>
          </Avatar>
          <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-running ring-2 ring-sidebar" aria-hidden />
        </span>
        <span className="grid min-w-0 flex-1 text-left leading-tight">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium">{name}</span>
            {invites > 0 ? (
              <span className="shrink-0 rounded-full bg-destructive px-1.5 text-[10px] leading-4 font-semibold text-white tabular-nums" title={`${invites} pending ${invites === 1 ? "invitation" : "invitations"}`}>
                {invites}
              </span>
            ) : null}
          </span>
          <span className="flex items-center gap-1 truncate text-xs text-muted-foreground" title={currentUser?.email}>
            <GlobeIcon className="size-3 shrink-0" />
            <span className="truncate">{SERVER_NAME}</span>
          </span>
        </span>
        <ChevronsUpDownIcon className="ml-auto size-4 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-60" side="right" align="end" sideOffset={10}>
        <DropdownMenuItem onClick={() => navigate("/account/profile")}>
          <UserIcon />
          Profile
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate("/account/invitations")}>
          <MailIcon />
          Invitations
          {invites > 0 ? <span className="ml-auto rounded-full bg-destructive px-1.5 text-[10px] leading-4 font-semibold text-white tabular-nums">{invites}</span> : null}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate("/account/settings")}>
          <SettingsIcon />
          Settings
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate("/account/servers")}>
          <ServerIcon />
          Servers and accounts
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onClick={() => {
            void logout().then(() => navigate(V3_LOGIN, { replace: true }))
          }}
        >
          <LogOutIcon />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/// A truthful feed indicator. The design has none, so it only shows when the
/// feed is NOT live (reconnecting, syncing): a dead feed must be visible
/// rather than silently stale (same rule as v2's header), a healthy one quiet.
function LiveStatus() {
  const { realtimeStatus, isSyncing, refresh } = useWorkspace()
  if (!isSyncing && realtimeStatus === "live") return null
  const label = isSyncing ? "Syncing" : realtimeStatus === "reconnecting" ? "Reconnecting" : "Connecting"
  return (
    <Button variant="ghost" size="sm" onClick={refresh} disabled={isSyncing} title="Refetch the workspace">
      <span className={cn("size-2 animate-pulse rounded-full", realtimeStatus === "reconnecting" ? "bg-blocked" : "bg-muted-foreground")} />
      {label}
    </Button>
  )
}

/// tf-shell's header chip: who is live, linking to Agents.
function LiveChip({ agents }: { agents: LiveAgent[] }) {
  if (!agents.length) return null
  return (
    <Link to="/api-keys" className="hidden items-center gap-1.5 rounded-full border border-border py-0.5 pr-2 pl-0.5 hover:bg-accent sm:flex" aria-label={`${agents.length} agents live`} title={agents.map((a) => a.name).join(", ")}>
      <span className="flex -space-x-1">
        {agents.slice(0, 3).map((a) => (
          <ActorAvatar key={a.id} model={a.model} name={a.name} size="xs" className="ring-1 ring-background" />
        ))}
      </span>
      <span className="size-1.5 rounded-full bg-running" aria-hidden />
      <span className="text-xs tabular-nums">{agents.length}</span>
    </Link>
  )
}

export function V3Shell({ title, actions, flush, children }: { title: ReactNode; actions?: ReactNode; flush?: boolean; children: ReactNode }) {
  const { pathname } = useLocation()
  const { counts, live, currentUser } = useWorkspace()
  const side = useSidebarData()
  const navCounts: NavCounts = { ...counts, inbox: side.inbox, chat: side.chat.unread, decisions: side.decisions }
  const active = activeNavId(pathname)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const mainRef = useRef<HTMLElement>(null)
  useScrollMemory(mainRef)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        setPaletteOpen((o) => !o)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  return (
    <AvatarProvider project={live?.project.id ?? null} members={live?.members ?? NO_MEMBERS} me={currentUser ?? null}>
    <SidebarProvider className="h-svh overflow-hidden" style={{ "--sidebar-width": "16rem" } as CSSProperties}>
      <Sidebar collapsible="icon">
        {/* Exactly the top bar's height (h-14) with its border, so the two line up. */}
        <SidebarHeader className="h-14 justify-center border-b border-sidebar-border py-0 group-data-[collapsible=icon]:h-auto group-data-[collapsible=icon]:py-2">
          <SidebarMenu>
            <SidebarMenuItem className="flex items-center gap-1 group-data-[collapsible=icon]:flex-col">
              <ProjectSwitcher />
              <RailToggle />
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent>
          {V3_NAV.filter((g) => !g.pinned).map((group, gi) => {
            const menu = (
              <SidebarMenu>
                {group.items
                  .filter((item) => !item.paletteOnly)
                  .map((item) => (
                    <NavLink key={item.id} item={item} active={item.id === active} counts={navCounts} mention={side.chat.mention} />
                  ))}
              </SidebarMenu>
            )
            const block = !group.collapsible ? (
              <SidebarGroup key={group.title}>
                <SidebarGroupLabel className={LABEL}>{group.title}</SidebarGroupLabel>
                <SidebarGroupContent>{menu}</SidebarGroupContent>
              </SidebarGroup>
            ) : (
              <Collapsible key={`${group.title}-${group.items.some((i) => i.id === active)}`} defaultOpen={group.items.some((i) => i.id === active)} className="group/collapsible">
                <SidebarGroup>
                  <SidebarGroupLabel className={cn(LABEL, "gap-1")} render={<CollapsibleTrigger />}>
                    <ChevronRightIcon className="transition-transform group-data-[open]/collapsible:rotate-90" />
                    {group.title}
                  </SidebarGroupLabel>
                  <CollapsibleContent>
                    <SidebarGroupContent>{menu}</SidebarGroupContent>
                  </CollapsibleContent>
                </SidebarGroup>
              </Collapsible>
            )
            // Live now sits under the Project block (Work, Project, Live now, ...).
            return gi === 1 ? (
              <div key={group.title} className="contents">
                {block}
                <LiveNow agents={side.agents} />
              </div>
            ) : (
              block
            )
          })}
          <RailAgents agents={side.agents} />
          <ChatSection title="Favorites" rows={side.favorites} pathname={pathname} />
          {/* #1506: folded by default, so the sidebar is the app's nav first;
              a folded section still says how many are unread. */}
          <ChatSection title="Rooms" rows={side.rooms} pathname={pathname} action={{ label: "New room", to: "/chat?new=room" }} startClosed />
          <ChatSection title="Direct messages" rows={side.dms} pathname={pathname} action={{ label: "New message", to: "/chat?new=dm" }} startClosed />
          <UnreadEverywhere rows={side.unreadEverywhere} />
        </SidebarContent>
        <SidebarFooter className="gap-0 p-0">
          {V3_NAV.filter((g) => g.pinned).map((group) => (
            <PinnedGroup key={group.title} title={group.title}>
              {group.items.map((item) => (
                <NavLink key={item.id} item={item} active={item.id === active} counts={navCounts} mention={false} />
              ))}
            </PinnedGroup>
          ))}
          <SidebarMenu className="border-t border-sidebar-border p-2">
            <SidebarMenuItem>
              <UserMenu />
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset className="relative h-svh min-w-0 overflow-hidden">
        {/* One static header on every page: search on the left, the app's
            standing actions on the right. Page titles and page actions live
            in the page (PageHeading), not here. */}
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-4">
          <SidebarTrigger className="-ml-1 md:hidden" />
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="flex h-9 w-full max-w-md min-w-0 items-center gap-2 rounded-full border border-input bg-muted/40 px-3.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            aria-label="Search or jump to (Ctrl K)"
          >
            <SearchIcon className="size-4 shrink-0" />
            <span className="truncate">Search tasks, rooms, agents, pages…</span>
            <Kbd className="ml-auto hidden sm:inline-flex">Ctrl K</Kbd>
          </button>
          <div className="ml-auto flex items-center gap-1.5">
            <WaitingAlert waiting={side.waitingEverywhere} />
            <LiveStatus />
            <LiveChip agents={side.agents} />
            <HeaderActions />
            <PinnedProjectStack />
            <PinActiveButton />
            <ThemeToggle />
          </div>
        </header>
        <OfflineBanner />
        <WaitingBanner waiting={side.waiting} />
        {flush && actions ? (
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
            <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h1>
            {actions}
          </div>
        ) : null}
        <main ref={mainRef} className={cn("min-h-0 flex-1", flush ? "overflow-hidden" : "overflow-y-auto p-4 lg:p-6")}>
 {/* #1093: a short fade when you move between SECTIONS (keyed on
              /<section>, so switching a chat or a task inside one section
              keeps its state), skipped under prefers-reduced-motion. Opacity
              only: no layout shift. */}
          <div key={sectionOf(pathname)} className={cn("motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150", flush && "h-full")}>
            <div className={cn("w-full", flush && "h-full")}>
            {!flush ? (
              <div className="mb-5 flex flex-wrap items-center gap-3 border-b border-border/60 pb-3.5">
                <h1 className="min-w-0 flex-1 truncate text-xl font-semibold tracking-tight">{title}</h1>
                {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
              </div>
            ) : null}
            {children}
            </div>
          </div>
        </main>
      </SidebarInset>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <DetailSheetHost />
    </SidebarProvider>
    </AvatarProvider>
  )
}
