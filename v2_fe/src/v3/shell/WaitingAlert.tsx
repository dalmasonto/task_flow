/// #1518: the header's red "waiting" button. It counts every agent paused on a
/// question for me, in ALL my projects, and lists them: picking one switches
/// to its project and opens the agent's DM, where the question is answered.
import { useState } from "react"
import { useNavigate } from "react-router-dom"
import { MessageCircleQuestionIcon } from "lucide-react"

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { liveId } from "@/lib/live-mappers"

import { useWorkspace } from "../workspace"
import type { WaitingPrompt } from "./use-sidebar-data"
import { waitedFor } from "./WaitingBanner"
import { groupWaiting, waitingAria, waitingLabel } from "./waiting-logic"

export function WaitingAlert({ waiting }: { waiting: WaitingPrompt[] }) {
  const { projects, activeProject, chooseProject } = useWorkspace()
  const navigate = useNavigate()
  const now = useLivenessNow()
  const [open, setOpen] = useState(false)
  if (!waiting.length) return null

  const current = activeProject ? liveId(activeProject.id) : null
  const groups = groupWaiting(waiting, (p) => projects.find((x) => liveId(x.id) === p)?.name ?? null, current)
  const answer = (w: WaitingPrompt) => {
    setOpen(false)
    if (w.project !== current) chooseProject(String(w.project))
    navigate(`/chat?agent=${w.agent}`)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={waitingAria(waiting)}
        className="relative flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-destructive px-2.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-destructive/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-destructive"
      >
        <span className="absolute -top-1 -right-1 flex size-2.5" aria-hidden>
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-destructive opacity-75 motion-reduce:animate-none" />
          <span className="relative inline-flex size-2.5 rounded-full bg-destructive ring-2 ring-background" />
        </span>
        <MessageCircleQuestionIcon className="size-4" aria-hidden />
        {/* The count alone on a phone, where the header has no room to spare. */}
        <span className="tabular-nums sm:hidden">{waiting.length}</span>
        <span className="hidden tabular-nums sm:inline">{waitingLabel(waiting)}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(24rem,calc(100vw-2rem))] gap-0 p-0">
        <div className="border-b border-border px-3 py-2.5">
          <p className="text-sm font-semibold">Agents waiting on you</p>
          <p className="text-xs text-muted-foreground">Each one is paused until its question is answered.</p>
        </div>
        <div className="max-h-[min(24rem,60vh)] overflow-y-auto p-1.5">
          {groups.map((g) => (
            <section key={g.project} aria-label={g.name} className="mb-1 last:mb-0">
              <h3 className="flex items-center gap-2 px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">
                <span className="min-w-0 truncate">{g.name}</span>
                {g.current ? <span className="shrink-0 rounded-full bg-muted px-1.5 py-px">this project</span> : null}
                <span className="ml-auto shrink-0 tabular-nums">{g.items.length}</span>
              </h3>
              <ul>
                {g.items.map((w) => (
                  <li key={w.prompt}>
                    <button type="button" onClick={() => answer(w)} className="flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none">
                      <span className="flex items-baseline gap-2">
                        <span className="min-w-0 flex-1 truncate text-sm font-medium">{w.agent_label ?? `Agent ${w.agent}`}</span>
                        <span className="shrink-0 text-xs text-destructive tabular-nums">waiting {waitedFor(w.at, now)}</span>
                      </span>
                      <span className="line-clamp-2 text-xs text-muted-foreground">{w.question}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}
