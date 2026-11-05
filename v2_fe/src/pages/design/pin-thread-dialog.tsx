/// The pin-thread dialog (#1060, Dalmas's msg 5518): clicking a comment pin, or
/// a comment in the Comments tab, opens the whole conversation for that pin —
/// the comment, the agent's replies and resolution note — with a reply box.
///
/// The thread is the design-room message the comment was handed off in
/// (`thread_id`, set by dispatch) plus every reply to it. Replies posted here
/// are addressed to the same agent, so they reach its pane like the hand-off.

import { useEffect, useState } from "react"
import { CrosshairIcon, RotateCcwIcon, SendIcon } from "lucide-react"

import { MarkdownRenderer } from "@/components/markdown-renderer"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import type { TaskflowAgentMessage } from "@/api/client"
import { dispatchDesignComments, updateDesignComment, type DesignAgent, type DesignComment } from "@/lib/design-api"
import { fetchMessageThread, sendTaskflowAgentMessage } from "@/lib/taskflow-api"
import { cn } from "@/lib/utils"

import { pinTone, threadReplies } from "./comment-ui"
import { commentElementPath, commentResolutionNote, commentRoute } from "./design-comments"
import { pinNumber } from "./design-selection"

const STATUS_LABEL: Record<DesignComment["status"], string> = {
  open: "Not sent",
  sent: "With an agent",
  addressed: "Addressed",
  dismissed: "Dismissed",
}

function time(at: string | null): string {
  if (!at) return ""
  const d = new Date(at)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

export function PinThreadDialog({
  projectId,
  comment,
  agents,
  agentId,
  onAgentUsed,
  onClose,
  onChanged,
  onShowPin,
}: {
  projectId: number
  comment: DesignComment | null
  agents: DesignAgent[]
  agentId: number | null
  onAgentUsed: (agentId: number) => void
  onClose: () => void
  onChanged: () => void
  onShowPin: (comment: DesignComment) => void
}) {
  const [messages, setMessages] = useState<TaskflowAgentMessage[]>([])
  const [reply, setReply] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const rootId = comment?.thread_id ? Number(comment.thread_id) : null

  // Bumped after a reply is sent, to refetch the thread.
  const [epoch, setEpoch] = useState(0)
  const [loaded, setLoaded] = useState<number | null>(null)
  useEffect(() => {
    if (!rootId || !Number.isInteger(rootId)) return
    let cancelled = false
    fetchMessageThread(rootId)
      .then((rows) => !cancelled && setMessages(rows))
      .catch(() => !cancelled && setError("Could not load the thread."))
      .finally(() => !cancelled && setLoaded(rootId))
    return () => {
      cancelled = true
    }
  }, [rootId, epoch])
  const loading = rootId !== null && loaded !== rootId

  if (!comment) return null
  const root = messages.find((m) => m.id === rootId) ?? null
  const replies = rootId ? threadReplies(messages, rootId) : []
  const note = commentResolutionNote(comment)
  const agentName = agents.find((a) => a.id === (root?.target_agent ?? agentId))?.display_name ?? null

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work.")
    } finally {
      setBusy(false)
    }
  }

  const sendReply = () =>
    act(async () => {
      const body = reply.trim()
      if (!body || !root) return
      await sendTaskflowAgentMessage({
        channel: root.channel,
        body_markdown: body,
        reply_to: root.id,
        targets: root.target_agent ? [{ kind: "agent", id: root.target_agent }] : undefined,
      })
      setReply("")
      setEpoch((n) => n + 1)
    })

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[90vh] w-[min(48rem,calc(100vw-1rem))] flex-col gap-0 overflow-hidden p-0">
        <div className="flex shrink-0 items-start gap-3 border-b p-4 pr-12">
          <span
            className={cn(
              "grid size-7 shrink-0 place-items-center rounded-full rounded-bl-none text-sm font-semibold",
              pinTone(comment),
            )}
          >
            {pinNumber(comment.id)}
          </span>
          <div className="min-w-0 flex-1">
            <DialogTitle className="line-clamp-2 text-base">{comment.body}</DialogTitle>
            <DialogDescription className="mt-0.5 flex flex-wrap gap-x-2 text-xs">
              <span>{commentRoute(comment)}</span>
              <span className="font-mono">{commentElementPath(comment)}</span>
              {comment.src_ref ? <span className="font-mono">{comment.src_ref}</span> : null}
              <span>{comment.viewport}</span>
            </DialogDescription>
          </div>
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium">{STATUS_LABEL[comment.status]}</span>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-[1fr_15rem] md:overflow-hidden">
          <div className="min-h-0 space-y-4 p-4 md:overflow-y-auto">
            <div>
              <p className="text-sm">
                <span className="font-medium">{comment.author.replace(/^operator:/, "")}</span>
                {root ? <span className="ml-1.5 text-xs text-muted-foreground">sent to {agentName ?? "an agent"}</span> : null}
              </p>
              <p className="mt-1 whitespace-pre-line text-sm leading-6">{comment.body}</p>
            </div>
            {loading ? <p className="text-xs text-muted-foreground">Loading the thread…</p> : null}
            {replies.map((m) => (
              <div key={m.id}>
                <p className="text-sm">
                  <span className="font-medium">{m.sender_label}</span>
                  <span className="ml-1.5 text-xs text-muted-foreground">{time(m.created_at)}</span>
                </p>
                <div className="mt-1 text-sm">
                  <MarkdownRenderer content={m.body_markdown} compact />
                </div>
              </div>
            ))}
            {note ? (
              <div className="rounded-lg border bg-muted/40 p-3 text-sm">
                <p className="text-xs font-medium text-muted-foreground">Resolution note</p>
                <p className="mt-1 whitespace-pre-line">{note}</p>
              </div>
            ) : null}
            {!root && comment.status === "open" ? (
              <p className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
                Not sent yet. Send it to start the thread; the agent's replies will show here and in the design chat.
              </p>
            ) : null}
          </div>

          <div className="space-y-3 border-t bg-muted/30 p-4 text-xs md:overflow-y-auto md:border-l md:border-t-0">
            <dl className="grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-1.5">
              <dt className="text-muted-foreground">Page</dt>
              <dd>{commentRoute(comment)}</dd>
              <dt className="text-muted-foreground">Scope</dt>
              <dd>{comment.scope === "component" ? "Everywhere it is used" : "Just this page"}</dd>
              {comment.component_name ? (
                <>
                  <dt className="text-muted-foreground">Component</dt>
                  <dd className="font-mono">{comment.component_name}</dd>
                </>
              ) : null}
              <dt className="text-muted-foreground">Agent</dt>
              <dd>{root ? agentName ?? "an agent" : "not sent"}</dd>
            </dl>
            <Button variant="outline" size="sm" className="w-full gap-1.5" onClick={() => onShowPin(comment)}>
              <CrosshairIcon className="size-3.5" />
              Show pin on canvas
            </Button>
          </div>
        </div>

        <div className="shrink-0 space-y-2 border-t p-3">
          {root ? (
            <Textarea
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault()
                  void sendReply()
                }
              }}
              placeholder="Reply in this thread"
              rows={2}
              className="field-sizing-fixed resize-none"
            />
          ) : null}
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          <div className="flex items-center gap-2">
            {comment.status === "addressed" || comment.status === "dismissed" ? (
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5"
                disabled={busy}
                onClick={() => void act(() => updateDesignComment(projectId, comment.id, { status: "open" }))}
              >
                <RotateCcwIcon className="size-3.5" />
                Reopen
              </Button>
            ) : comment.status === "open" ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void act(() => updateDesignComment(projectId, comment.id, { status: "dismissed" }))}
              >
                Dismiss
              </Button>
            ) : null}
            {root ? (
              <span className="ml-auto hidden text-xs text-muted-foreground sm:inline">The reply also shows in the design chat.</span>
            ) : null}
            {root ? (
              <Button size="sm" className="gap-1.5" disabled={busy || !reply.trim()} onClick={() => void sendReply()}>
                <SendIcon className="size-3.5" />
                Send
              </Button>
            ) : comment.status === "open" ? (
              <Button
                size="sm"
                className="ml-auto gap-1.5"
                disabled={busy || !agentId}
                onClick={() =>
                  agentId &&
                  void act(async () => {
                    await dispatchDesignComments(projectId, [comment.id], agentId)
                    onAgentUsed(agentId)
                  })
                }
              >
                <SendIcon className="size-3.5" />
                {agents.find((a) => a.id === agentId) ? `Send to ${agents.find((a) => a.id === agentId)!.display_name}` : "No agent linked"}
              </Button>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
