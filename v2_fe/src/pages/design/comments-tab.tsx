/// The right panel's Comments tab (#1060).
///
/// Replaces the list that used to sit under the Inspector, where it scrolled
/// out of view and needed a checkbox + a separate agent picker to send. Here
/// every open comment has its own one-click "Send to <agent>", and the list is
/// filtered by where each comment is in its life: Open, Sent, Done.

import { useMemo, useState } from "react"
import { CheckCircle2Icon, MessageSquareIcon, RotateCcwIcon, SendIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import {
  dispatchDesignComments,
  updateDesignComment,
  type DesignAgent,
  type DesignComment,
} from "@/lib/design-api"

import { commentElementPath, commentResolutionNote, commentRoute } from "./design-comments"
import { pinNumber } from "./design-selection"
import { commentBucket, pinTone, type CommentFilter } from "./comment-ui"

export function CommentsTab({
  projectId,
  comments,
  agents,
  agentId,
  onAgentUsed,
  onChanged,
  onFocus,
  onOpenThread,
}: {
  projectId: number
  comments: DesignComment[]
  agents: DesignAgent[]
  /** The default agent (last used, else first). */
  agentId: number | null
  onAgentUsed: (agentId: number) => void
  onChanged: () => void
  /** Jump the canvas to the comment's pin. */
  onFocus: (comment: DesignComment) => void
  /** Open the pin-thread dialog. */
  onOpenThread: (comment: DesignComment) => void
}) {
  const [filter, setFilter] = useState<CommentFilter>("open")
  const [busy, setBusy] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  const counts = useMemo(() => {
    const c = { open: 0, sent: 0, done: 0 }
    for (const comment of comments) c[commentBucket(comment)] += 1
    return c
  }, [comments])
  const shown = useMemo(
    () => comments.filter((c) => commentBucket(c) === filter).sort((a, b) => b.id - a.id),
    [comments, filter],
  )
  const agentName = agents.find((a) => a.id === agentId)?.display_name ?? null

  const run = async (id: number, action: () => Promise<unknown>) => {
    setBusy(id)
    setError(null)
    try {
      await action()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work.")
    } finally {
      setBusy(null)
    }
  }

  const FILTERS: Array<[CommentFilter, string]> = [
    ["open", "Open"],
    ["sent", "Sent"],
    ["done", "Done"],
  ]

  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex gap-1" role="tablist" aria-label="Filter comments">
        {FILTERS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={filter === id}
            onClick={() => setFilter(id)}
            className={cn(
              "rounded-full px-2.5 py-1 text-xs tabular-nums",
              filter === id ? "bg-primary font-medium text-primary-foreground" : "border hover:bg-accent",
            )}
          >
            {label} {counts[id]}
          </button>
        ))}
      </div>

      {shown.length === 0 ? (
        <p className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
          {filter === "open"
            ? "No open comments. Pick the Comment tool (C) and click an element."
            : filter === "sent"
              ? "Nothing waiting on an agent."
              : "Nothing done yet."}
        </p>
      ) : (
        <ul className="space-y-2">
          {shown.map((c) => {
            const note = commentResolutionNote(c)
            return (
              <li key={c.id} className="rounded-lg border bg-card p-3 text-sm">
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => onFocus(c)}
                    title="Show the pin on the canvas"
                    className={cn(
                      "grid size-5 shrink-0 place-items-center rounded-full rounded-bl-none text-[11px] font-semibold",
                      pinTone(c),
                    )}
                  >
                    {pinNumber(c.id)}
                  </button>
                  <button type="button" onClick={() => onFocus(c)} className="font-medium hover:underline">
                    {commentRoute(c)}
                  </button>
                  <span className="min-w-0 truncate font-mono text-muted-foreground">{commentElementPath(c)}</span>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenThread(c)}
                  className="mt-1.5 block w-full text-left leading-5 hover:text-foreground/80"
                >
                  <span className="line-clamp-3 whitespace-pre-line">{c.body}</span>
                </button>
                {note ? <p className="mt-1.5 rounded bg-muted/60 p-1.5 text-xs">{note}</p> : null}

                <div className="mt-2 flex items-center gap-2 text-xs">
                  {c.status === "open" ? (
                    <>
                      <span className="text-muted-foreground">Not sent yet</span>
                      <Button
                        size="sm"
                        className="ml-auto h-7 gap-1 px-2 text-xs"
                        disabled={!agentId || busy === c.id}
                        onClick={() =>
                          agentId &&
                          void run(c.id, async () => {
                            await dispatchDesignComments(projectId, [c.id], agentId)
                            onAgentUsed(agentId)
                          })
                        }
                      >
                        <SendIcon className="size-3" />
                        {agentName ? `Send to ${agentName}` : "No agent linked"}
                      </Button>
                    </>
                  ) : c.status === "sent" ? (
                    <>
                      <span className="text-blue-600 dark:text-blue-400">With an agent</span>
                      <button
                        type="button"
                        className="ml-auto inline-flex items-center gap-1 text-blue-600 hover:underline dark:text-blue-400"
                        onClick={() => onOpenThread(c)}
                      >
                        <MessageSquareIcon className="size-3.5" />
                        Thread
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                        <CheckCircle2Icon className="size-3.5" />
                        {c.status === "addressed" ? "Addressed" : "Dismissed"}
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        className="ml-auto h-7 gap-1 px-2 text-xs"
                        disabled={busy === c.id}
                        title="Not right yet? Reopen it and send it again."
                        onClick={() =>
                          void run(c.id, () => updateDesignComment(projectId, c.id, { status: "open" }))
                        }
                      >
                        <RotateCcwIcon className="size-3" />
                        Reopen
                      </Button>
                    </>
                  )}
                </div>
                {c.status === "open" ? (
                  <button
                    type="button"
                    className="mt-1 text-xs text-muted-foreground hover:text-foreground"
                    disabled={busy === c.id}
                    onClick={() =>
                      void run(c.id, () => updateDesignComment(projectId, c.id, { status: "dismissed" }))
                    }
                  >
                    Dismiss
                  </button>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <p className="text-xs text-muted-foreground">Click a pin number to find it on the canvas, or the text to open its thread.</p>
    </div>
  )
}
