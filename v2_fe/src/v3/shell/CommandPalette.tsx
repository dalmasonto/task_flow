/// The ⌘K palette (design: command-palette.html): tasks, agents with their
/// quick actions, actions, and every page. Reads App's live state only; the
/// palette never fetches. "Ask an agent" arrives with the v3 chat (group 5).
import { useRef, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { Command as CommandPrimitive } from "cmdk"
import { MessageSquareIcon, MoonIcon, PencilIcon, PlusIcon, SearchIcon, SunIcon, TerminalIcon, XIcon } from "lucide-react"

import { Command, CommandEmpty, CommandGroup, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Kbd } from "@/components/ui/kbd"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { cn } from "@/lib/utils"

import { ActorAvatar } from "../components/actor-avatar"
import { detailHref } from "../lib/detail-params"
import { useWorkspace } from "../workspace"
import { V3_NAV } from "./nav"
import { paletteAgents, paletteTasks, taskSearchValue } from "./palette-logic"
import { toggleTheme, useIsDark } from "./theme-action"

const STATUS_DOT: Record<string, string> = {
  not_started: "bg-muted-foreground/50",
  in_progress: "bg-running",
  review: "bg-review",
  blocked: "bg-blocked",
  done: "bg-done",
}

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  const { projects, activeProject, projectTasks, live, chooseProject } = useWorkspace()
  const now = useLivenessNow()
  const agents = live ? paletteAgents(live.agents, live.agentSessions, now) : []
  const tasks = paletteTasks(projectTasks)
  const dark = useIsDark()

  const [query, setQuery] = useState("")
  const input = useRef<HTMLInputElement>(null)
  const setOpen = (o: boolean) => {
    if (!o) setQuery("")
    onOpenChange(o)
  }

  const go = (to: string) => {
    setOpen(false)
    navigate(to)
  }

  return (
    // Opens near the top (like a browser's address bar), wide, one surface:
    // the input row is the header, the list scrolls under it, keys at the foot.
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        showCloseButton={false}
        className="top-[10vh] w-[min(44rem,calc(100vw-2rem))] max-w-none translate-y-0 gap-0 overflow-hidden p-0 v3:gap-0 v3:rounded-2xl v3:bg-popover v3:p-0 data-ending-style:scale-[0.98] data-starting-style:scale-[0.98]"
      >
        <DialogTitle className="sr-only">Search</DialogTitle>
        <DialogDescription className="sr-only">Search tasks, agents and pages, or run an action</DialogDescription>
      <Command className="rounded-none bg-transparent p-0">
        {/* The same pill as the header's search and the Toolbox's. */}
        <div className="border-b border-border p-3">
        <div className="flex items-center gap-2 rounded-full border border-input bg-muted/40 px-4 focus-within:border-ring">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <CommandPrimitive.Input
            ref={input}
            value={query}
            onValueChange={setQuery}
            placeholder="Search tasks, agents and pages, or type a command…"
            className="h-11 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
          />
          {query ? (
            <button
              type="button"
              onClick={() => {
                setQuery("")
                input.current?.focus()
              }}
              className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              Clear
            </button>
          ) : null}
          <button type="button" onClick={() => setOpen(false)} aria-label="Close search" title="Close (Esc)" className="-mr-2 rounded-full p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
            <XIcon className="size-4" />
          </button>
        </div>
        </div>
        <CommandList className="max-h-[min(30rem,65vh)] p-2">
          <CommandEmpty>Nothing matches. Try a task number like #721.</CommandEmpty>

          {tasks.length > 0 ? (
            <CommandGroup heading={activeProject ? `Tasks in ${activeProject.name}` : "Tasks"}>
              {tasks.map((t) => (
                <CommandItem key={t.id} value={taskSearchValue(t)} onSelect={() => go(detailHref(pathname, search, { kind: "task", id: t.id }))} className="gap-2.5">
                  <span className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[t.status] ?? "bg-muted-foreground/50")} aria-hidden />
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-mono text-xs text-muted-foreground">#{t.id}</span> {t.title}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          ) : null}

          {agents.length > 0 ? (
            <CommandGroup heading="Agents">
              {agents.map((a) => (
                <CommandItem key={a.id} value={`agent ${a.name}`} onSelect={() => go(`/chat?agent=${a.id}`)} className="gap-2.5">
                  <ActorAvatar model={a.model} name={a.name} status={a.status} size="sm" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{a.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{a.detail}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <span className="inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
                      <MessageSquareIcon className="size-3" aria-hidden />
                      Message
                    </span>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                      onClick={(e) => {
                        e.stopPropagation()
                        go(`/agents/${a.id}`)
                      }}
                    >
                      <TerminalIcon className="size-3" aria-hidden />
                      Terminal
                    </button>
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          ) : null}

          <CommandGroup heading="Actions">
            <CommandItem value="new task create" onSelect={() => go(detailHref(pathname, search, { kind: "new-task", status: "not_started" }))}>
              <PlusIcon />
              New task
            </CommandItem>
            <CommandItem value="start a dm message direct" onSelect={() => go("/chat?new=dm")}>
              <PencilIcon />
              Start a DM with a person or agent
            </CommandItem>
            <CommandItem value="new project create" onSelect={() => go("/projects/new")}>
              <PlusIcon />
              New project
            </CommandItem>
            <CommandItem
              value="switch theme dark light mode"
              onSelect={() => {
                setOpen(false)
                void toggleTheme()
              }}
            >
              {dark ? <SunIcon /> : <MoonIcon />}
              Switch theme to {dark ? "light" : "dark"}
            </CommandItem>
          </CommandGroup>

          {V3_NAV.map((group) => (
            <CommandGroup key={group.title} heading={`Jump to: ${group.title}`}>
              {group.items.map((item) => (
                <CommandItem key={item.id} value={`go ${group.title} ${item.label}`} onSelect={() => go(item.href)}>
                  <item.icon />
                  {item.label}
                </CommandItem>
              ))}
            </CommandGroup>
          ))}

          {projects.length > 1 ? (
            <CommandGroup heading="Switch project">
              {projects.map((p) => (
                <CommandItem
                  key={p.id}
                  value={`project ${p.name}`}
                  onSelect={() => {
                    chooseProject(p.id)
                    setOpen(false)
                  }}
                >
                  <span className="truncate">{p.name}</span>
                  {p.id === activeProject?.id ? <CommandShortcut>Current</CommandShortcut> : null}
                </CommandItem>
              ))}
            </CommandGroup>
          ) : null}
        </CommandList>
        <div className="flex items-center gap-4 border-t border-border bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd> to move</span>
          <span className="flex items-center gap-1"><Kbd>Enter</Kbd> to open</span>
          <span className="ml-auto flex items-center gap-1"><Kbd>Esc</Kbd> to close</span>
        </div>
      </Command>
      </DialogContent>
    </Dialog>
  )
}
