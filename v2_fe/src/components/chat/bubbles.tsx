import { MessageAttachments } from "@/components/message-attachments"
import { QuestionCard } from "@/components/chat/structured-question"
import { Button } from "@/components/ui/button"
import { CheckCheckIcon, CheckIcon, CopyIcon, CrosshairIcon, EllipsisIcon, FileIcon, ImageIcon, ListPlusIcon, MessagesSquareIcon, PencilIcon, ReplyIcon, RotateCcwIcon, XIcon } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { MarkdownRenderer } from "@/components/markdown-renderer"
import { cn } from "@/lib/utils"
import { formatBytes } from "@/lib/attachment-kind"
import { formatMessageTime } from "@/lib/live-mappers"
import type { DesignRef } from "@/lib/design-ref"
import { messagePriorityOptions, type AgentMessage, type MessagePriority, type StagedFile } from "@/lib/workspace-view"
import { useEffect, useRef, useState, type ReactNode } from "react"


function messagePriorityLabel(priority: MessagePriority) {
  return messagePriorityOptions.find((option) => option.value === priority)?.label ?? "Normal"
}


function messagePriorityBadgeClass(priority: MessagePriority) {
  if (priority === "blocking") {
    return "bg-rose-100 text-rose-800 ring-rose-200 dark:bg-rose-950/40 dark:text-rose-200 dark:ring-rose-900/60"
  }

  if (priority === "needs-response") {
    return "bg-amber-100 text-amber-800 ring-amber-200 dark:bg-amber-950/40 dark:text-amber-200 dark:ring-amber-900/60"
  }

  return "bg-muted text-muted-foreground ring-border"
}


/// Pure gate for the header "Design" badge: shown only when the caller opted
/// in (false in the design rail, where every message already is design) AND
/// the message itself is flagged is_design.
///
/// VESTIGIAL after the design room landed, and kept deliberately. The ordinary
/// surfaces list rooms and EXCLUDE the design room, so a design message no longer
/// reaches them and this badge has no ordinary case left to fire on: on the
/// Agents page and the dock it can only appear for a row whose own `is_design`
/// mirror is true while it sits in a room that is not the design room — a legacy
/// row (the flag was client-declared until the destination started deciding it)
/// in a DM or a #42 Group, which `adopt_design_history` deliberately does not
/// move. So it is not a dead branch, it is a branch nothing new reaches; removing
/// it would change how those rows render, which is a decision about legacy rows
/// and not a cleanup.
export function shouldShowDesignBadge(showDesignBadge: boolean | undefined, isDesign: boolean | undefined): boolean {
  return Boolean(showDesignBadge) && Boolean(isDesign)
}


/// Label for the compact design-ref chip: the element's name if we have one,
/// falling back to the page it lives on, then a generic "element"; the source
/// location (component file/line) is appended when present.
export function designRefChipLabel(ref: DesignRef | null | undefined): string | null {
  if (!ref) return null
  const base = ref.componentName ?? ref.pagePath ?? "element"
  return ref.srcRef ? `${base} · ${ref.srcRef}` : base
}


/// Removable chips/thumbnails for files staged in the composer before send.
/// Images preview from their local object URL; other files show an icon + size.
export function StagedFileList({
  files,
  onRemove,
  onReference,
}: {
  files: StagedFile[]
  onRemove: (id: string) => void
  /** Drop [filename] at the composer caret so a message can point at this file. */
  onReference?: (staged: StagedFile) => void
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {files.map((staged) => {
        const isImage = staged.file.type.startsWith("image/")
        return (
          <div
            key={staged.id}
            className="flex items-center gap-2 rounded-lg border bg-background/90 py-1 pl-1 pr-1.5"
          >
            {/* The icon + name is the reference trigger; the X (below) removes.
                Clicking here inserts [name] at the composer caret. mousedown is
                prevented so the textarea keeps its selection instead of blurring
                to this button first. */}
            <button
              type="button"
              className={cn(
                "flex min-w-0 items-center gap-2 rounded-md text-left",
                onReference && "cursor-pointer hover:opacity-80",
              )}
              disabled={!onReference}
              title={onReference ? "Insert reference into the message" : undefined}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onReference?.(staged)}
            >
              {isImage && staged.previewUrl ? (
                <img
                  src={staged.previewUrl}
                  alt={staged.file.name}
                  className="size-9 shrink-0 rounded-md object-cover"
                />
              ) : (
                <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary ring-1 ring-primary/20">
                  {isImage ? <ImageIcon className="size-4" /> : <FileIcon className="size-4" />}
                </span>
              )}
              <div className="min-w-0">
                <p className="max-w-[10rem] truncate text-xs font-medium">{staged.file.name}</p>
                <p className="text-[0.7rem] text-muted-foreground">{formatBytes(staged.file.size)}</p>
              </div>
            </button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`Remove ${staged.file.name}`}
              onClick={() => onRemove(staged.id)}
            >
              <XIcon />
            </Button>
          </div>
        )
      })}
    </div>
  )
}


/// #107: one icon-sized bubble action with transient "done" feedback. `run`
/// does the work (usually a clipboard write); the icon flips to a check for a
/// moment so the click visibly landed.
export function BubbleAction({
  title,
  icon,
  run,
}: {
  title: string
  icon: ReactNode
  run: () => void | Promise<void>
}) {
  const [done, setDone] = useState(false)
  const resetTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current)
  }, [])
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      className="cursor-pointer rounded-md p-1 text-muted-foreground transition hover:bg-muted hover:text-foreground"
      onClick={async () => {
        try {
          await run()
          setDone(true)
          if (resetTimer.current !== null) window.clearTimeout(resetTimer.current)
          resetTimer.current = window.setTimeout(() => setDone(false), 1400)
        } catch {
          // A clipboard denial has no better surface than staying quiet.
        }
      }}
    >
      {done ? <CheckIcon className="size-3.5 text-emerald-600" /> : icon}
    </button>
  )
}


export function AgentChatBubble({
  message,
  onRetry,
  onCancel,
  onCreateTask,
  onEdit,
  onReply,
  onJumpTo,
  showDesignBadge = true,
  questionState,
  onOpenQuestion,
  onOpenThread,
  threadSummary,
  layout = "bubble",
  continued = false,
  renderAvatar,
  senderBadge,
  renderBody,
  renderActions,
  renderMenuItems,
  renderFooter,
  renderMeta,
  highlight = null,
}: {
  /// Row layout (tf-message): "me" for a message that mentions or targets
  /// you (tinted, with a ring on its left edge), "urgent" for an urgent one,
  /// "new" (#1503) for one that arrived since you last read the room.
  highlight?: "me" | "urgent" | "new" | null
  /// #1503, row layout: extra items for the toolbar's "More" menu (v3: react,
  /// pin, read receipts). With it the toolbar shows three actions (copy
  /// markdown, reply, reply in thread) and folds the rest into that menu.
  renderMenuItems?: (message: AgentMessage) => ReactNode
  message: AgentMessage
  onRetry?: (nonce: string) => void
  onCancel?: (nonce: string) => void
  onCreateTask?: (body: string) => void
  onEdit?: (messageId: number, body: string) => Promise<void>
  /// #317: start a reply to this message in the composer.
  onReply?: (message: AgentMessage) => void
  /// #317: scroll to the quoted parent (by message id).
  onJumpTo?: (messageId: string) => void
  /// Shows the header "Design" badge for is_design messages. Defaults to true
  /// so /agents is unchanged; the design rail passes false since every
  /// message shown there is already known to be design.
  showDesignBadge?: boolean
  /// #644: whether a question set on this message still needs an answer —
  /// derived by the thread (`questionState`), since the row itself does not
  /// carry it (an answer is just another message).
  questionState?: "open" | "answered" | "cancelled"
  /// #644: open the answer dialog for this message's question set.
  onOpenQuestion?: (message: AgentMessage) => void
  /// #1132: open this message's thread (a reply opens its root's thread).
  onOpenThread?: (rootId: string) => void
  /// #1132: this root's replies, for the "N replies" link under the bubble.
  threadSummary?: { replyCount: number; lastReplyAt: string | null } | null
  /// "bubble" (v2, the dock): chat bubbles, yours on the right. "row" (v3
  /// chat.html, #5918): flat full-width rows with the avatar on the left, a
  /// hover toolbar, and `continued` rows (same sender, moments later) without
  /// a repeated avatar and name.
  layout?: "bubble" | "row"
  continued?: boolean
  /// Row layout: the sender's avatar, and a short badge after the name ("agent").
  renderAvatar?: (from: string) => ReactNode
  senderBadge?: (from: string) => string | null
  /// Draw the body yourself (the design chat turns dispatched comments into
  /// cards). Null means "show it as markdown".
  renderBody?: (message: AgentMessage) => ReactNode | null
  /// Extra hover-toolbar buttons (v3: pin, react), after the thread button.
  renderActions?: (message: AgentMessage) => ReactNode
  /// Under the body and attachments (v3: reaction chips).
  renderFooter?: (message: AgentMessage) => ReactNode
  /// After the time in the header (v3: "Pinned").
  renderMeta?: (message: AgentMessage) => ReactNode
}) {
  const fromUser = message.from === "user"
  const row = layout === "row"
  const alignRight = fromUser
  // #107: the rendered-markdown container, so "Copy" can take the text AS
  // DISPLAYED (headings without #, list bullets, link text) rather than
  // re-deriving plain text from markdown a second way.
  const renderedRef = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.body)
  const [saving, setSaving] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)

  const canEdit = Boolean(onEdit && message.canEdit && message.status === "posted")
  const saveEdit = async () => {
    const body = draft.trim()
    if (!body || body === message.body || saving) {
      if (body === message.body || !body) setEditing(false)
      return
    }
    setSaving(true)
    setEditError(null)
    try {
      await onEdit!(Number(message.id), body)
      setEditing(false)
    } catch (error) {
      // Keep the editor open with the draft intact — closing would throw the
      // user's revision away on a transient failure.
      setEditError(error instanceof Error ? error.message : "Could not edit the message.")
    } finally {
      setSaving(false)
    }
  }

  const startEdit = () => {
    setDraft(message.body)
    setEditError(null)
    setEditing(true)
  }
  const posted = message.status === "posted"
  // #1503: three actions on show, the rest one click away. The bar stays up
  // while its menu is open (the pointer has left the row by then).
  const compactActions = (
    <span className="absolute -top-3 right-3 z-10 hidden items-center gap-0.5 rounded-lg border border-border bg-popover p-0.5 shadow-sm group-focus-within:flex group-hover:flex has-[[data-popup-open]]:flex">
      <BubbleAction
        title="Copy markdown"
        icon={<span className="block px-0.5 font-mono text-[9px] font-bold leading-[0.875rem]">MD</span>}
        run={() => navigator.clipboard.writeText(message.body)}
      />
      {onReply && posted ? <BubbleAction title="Reply" icon={<ReplyIcon className="size-3.5" />} run={() => onReply(message)} /> : null}
      {onOpenThread && posted ? (
        <BubbleAction title="Reply in thread" icon={<MessagesSquareIcon className="size-3.5" />} run={() => onOpenThread(message.threadRoot ?? message.id)} />
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label="More actions"
          title="More actions"
          className="cursor-pointer rounded-md p-1 text-muted-foreground transition hover:bg-muted hover:text-foreground data-[popup-open]:bg-muted data-[popup-open]:text-foreground"
        >
          <EllipsisIcon className="size-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem onClick={() => void navigator.clipboard.writeText(renderedRef.current?.innerText ?? message.body).catch(() => undefined)}>
            <CopyIcon />
            Copy text
          </DropdownMenuItem>
          {posted ? renderMenuItems?.(message) : null}
          {canEdit && !editing ? (
            <DropdownMenuItem onClick={startEdit}>
              <PencilIcon />
              Edit message
            </DropdownMenuItem>
          ) : null}
          {onCreateTask ? (
            <DropdownMenuItem onClick={() => onCreateTask(message.body)}>
              <ListPlusIcon />
              Create task
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  )

  const hasActions = Boolean(message.body.trim()) && message.status !== "sending" && message.status !== "failed"
  const actionsEl = row && renderMenuItems ? (
    hasActions ? compactActions : null
  ) : (
    <>
          {hasActions ? (
            <span className={row ? "absolute -top-3 right-3 z-10 hidden items-center gap-0.5 rounded-lg border border-border bg-popover p-0.5 shadow-sm group-focus-within:flex group-hover:flex" : "ml-auto flex items-center gap-0.5"}>
              {/* #107: copy AS RENDERED (what selecting the bubble would give)
                  vs copy the raw markdown source — both one click. */}
              <BubbleAction
                title="Copy text"
                icon={<CopyIcon className="size-3.5" />}
                run={() =>
                  navigator.clipboard.writeText(renderedRef.current?.innerText ?? message.body)
                }
              />
              <BubbleAction
                title="Copy markdown"
                icon={<span className="block px-0.5 font-mono text-[9px] font-bold leading-[0.875rem]">MD</span>}
                run={() => navigator.clipboard.writeText(message.body)}
              />
              {onReply && message.status === "posted" ? (
                <BubbleAction
                  title="Reply"
                  icon={<ReplyIcon className="size-3.5" />}
                  run={() => onReply(message)}
                />
              ) : null}
              {onOpenThread && message.status === "posted" ? (
                <BubbleAction
                  title="Reply in thread"
                  icon={<MessagesSquareIcon className="size-3.5" />}
                  run={() => onOpenThread(message.threadRoot ?? message.id)}
                />
              ) : null}
              {message.status === "posted" ? renderActions?.(message) : null}
              {canEdit && !editing ? (
                <BubbleAction
                  title="Edit message"
                  icon={<PencilIcon className="size-3.5" />}
                  run={() => {
                    setDraft(message.body)
                    setEditError(null)
                    setEditing(true)
                  }}
                />
              ) : null}
              {onCreateTask ? (
                <button
                  type="button"
                  className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground"
                  title="Create a task from this message — first line becomes the title"
                  onClick={() => onCreateTask(message.body)}
                >
                  + Task
                </button>
              ) : null}
            </span>
          ) : null}
    </>
  )

  const badge = row && !fromUser ? (senderBadge?.(message.from) ?? null) : null
  return (
    <article
      data-message-id={message.id}
      className={cn(
        row ? "group relative -mx-4 flex gap-3 px-4" : "flex",
        row && (highlight === "me" ? "bg-accent/60 shadow-[inset_2px_0_0_var(--ring)]" : highlight === "urgent" ? "bg-destructive/5 shadow-[inset_2px_0_0_var(--destructive)]" : highlight === "new" ? "bg-primary/[0.07] shadow-[inset_3px_0_0_var(--primary)] hover:bg-primary/[0.12]" : "hover:bg-muted"),
        row ? (continued ? "py-0.5" : "pt-2 pb-0.5") : alignRight ? "justify-end" : "justify-start",
      )}
    >
      {row ? (
        <div className="w-9 shrink-0">
          {continued ? (
            <span className="block pt-1 text-right text-[0.65rem] text-muted-foreground opacity-0 tabular-nums group-hover:opacity-100">{message.time}</span>
          ) : (
            renderAvatar?.(message.from)
          )}
        </div>
      ) : null}
      {row ? actionsEl : null}
      <div
        className={cn(
          row ? "min-w-0 flex-1" : "max-w-[88%] rounded-lg border p-3 shadow-sm sm:max-w-[82%]",
          row ? null : fromUser ? "agent-sent-bubble" : alignRight ? "bg-accent/75" : "bg-background/95"
        )}
      >
        <div className={cn("flex flex-wrap items-center gap-2 text-xs", row ? "mb-0.5" : "mb-2", row && continued && "hidden")}>
          <span className={cn("font-semibold", row && "text-sm")}>{fromUser ? "You" : message.from}</span>
          {badge ? <span className="rounded-md bg-muted px-1.5 py-0.5 text-[0.65rem] font-medium text-muted-foreground">{badge}</span> : null}
          <span className={cn("text-muted-foreground", message.status === "failed" && "text-rose-600 dark:text-rose-300")}>
            {message.time}
          </span>
          {renderMeta?.(message)}
          {message.editedAt ? (
            <span
              className="text-[0.65rem] italic text-muted-foreground/80"
              title={`Edited ${formatMessageTime(message.editedAt, "just now")}`}
            >
              (edited)
            </span>
          ) : null}
          {message.priority && message.priority !== "normal" ? (
            <span className={cn("rounded-full px-2 py-0.5 font-medium ring-1", messagePriorityBadgeClass(message.priority))}>
              {messagePriorityLabel(message.priority)}
            </span>
          ) : null}
          {shouldShowDesignBadge(showDesignBadge, message.isDesign) ? (
            <span className="rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary ring-1 ring-primary/20">
              Design
            </span>
          ) : null}
          {/* Capture a spoken commitment as a task without leaving the thread —
              the whole point is that it costs one click, not a form. Hidden for
              a message still in flight: there is nothing durable to capture yet. */}
          {/* `!message.status` was always false: a SAVED message carries
              status "posted", only in-flight ones are "sending"/"failed". Test
              the states that actually mean "not durable yet". */}
          {row ? null : actionsEl}
        </div>
        {editing ? (
          <div className="space-y-2">
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              rows={Math.min(12, Math.max(3, draft.split("\n").length))}
              autoFocus
              className="w-full min-w-56 resize-y rounded-md border bg-background p-2 font-mono text-xs leading-5 text-foreground focus:outline-none focus:ring-2 focus:ring-ring/40"
              onKeyDown={(event) => {
                // Enter inserts newlines as usual — markdown is multi-line.
                // Cmd/Ctrl+Enter saves, Escape cancels.
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") void saveEdit()
                if (event.key === "Escape") setEditing(false)
              }}
            />
            {editError ? <p className="text-xs text-rose-600 dark:text-rose-300">{editError}</p> : null}
            <div className="flex items-center gap-2">
              <Button type="button" size="xs" disabled={saving} onClick={() => void saveEdit()}>
                {saving ? "Saving…" : "Save"}
              </Button>
              <Button type="button" variant="ghost" size="xs" disabled={saving} onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <span className="text-[0.65rem] text-muted-foreground">Ctrl+Enter to save · Esc to cancel</span>
            </div>
          </div>
        ) : (
          <>
            {message.replyTo ? (
              // #317: the quoted parent. A button when it can be jumped to; a
              // plain note when the parent is not among the loaded messages.
              message.replyTo.missing ? (
                <div className="mb-2 border-l-2 border-muted-foreground/40 pl-2 text-xs italic text-muted-foreground">
                  Reply to an earlier message (not loaded)
                </div>
              ) : (
                <button
                  type="button"
                  className="mb-2 block w-full rounded-r-md border-l-2 border-primary/60 bg-muted/50 px-2 py-1 text-left text-xs hover:bg-muted"
                  title="Show the message this replies to"
                  onClick={() => onJumpTo?.(message.replyTo!.id)}
                >
                  <span className="font-medium">{message.replyTo.from}</span>
                  <span className="line-clamp-2 text-muted-foreground">{message.replyTo.excerpt}</span>
                </button>
              )
            ) : null}
            {message.designRef ? (
              <div className="mb-2 inline-flex max-w-full items-center gap-1 truncate rounded-md border bg-muted/50 px-2 py-1 text-xs text-muted-foreground">
                <CrosshairIcon className="size-3 shrink-0" />
                <span className="truncate">{designRefChipLabel(message.designRef)}</span>
              </div>
            ) : null}
            {renderBody?.(message) ?? (
              <div ref={renderedRef}>
                <MarkdownRenderer
                  content={message.body}
                  compact
                />
              </div>
            )}
          </>
        )}
        {message.questions ? (
          <div className="mt-3">
            <QuestionCard
              raw={message.questions}
              state={questionState ?? "answered"}
              onOpen={() => onOpenQuestion?.(message)}
            />
          </div>
        ) : null}
        {message.attachments?.length ? (
          <div className="mt-3">
            <MessageAttachments attachments={message.attachments} />
          </div>
        ) : null}
        {message.status === "posted" ? renderFooter?.(message) : null}
        {onOpenThread && message.threadRoot ? (
          <button type="button" className="mt-2 block text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => onOpenThread(message.threadRoot!)}>
            Replied in a thread
          </button>
        ) : null}
        {onOpenThread && threadSummary?.replyCount ? (
          <button type="button" className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline" onClick={() => onOpenThread(message.id)}>
            <MessagesSquareIcon className="size-3.5" />
            {threadSummary.replyCount} {threadSummary.replyCount === 1 ? "reply" : "replies"}
            {threadSummary.lastReplyAt ? <span className="font-normal text-muted-foreground">· last {formatMessageTime(threadSummary.lastReplyAt, "")}</span> : null}
          </button>
        ) : null}
        {message.choices ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {message.choices.map((choice) => (
              <Button key={choice} variant="outline" size="xs" className="bg-background/85">
                {choice}
              </Button>
            ))}
          </div>
        ) : null}
        {message.status === "failed" && message.nonce ? (
          <div className="mt-3 flex flex-col gap-2 text-xs text-rose-700 dark:text-rose-300">
            {/* Show the server's reason (e.g. a too-large-file message) so the
                user knows what to fix, falling back to a generic line. */}
            <span>{message.error ?? "Message failed to send."}</span>
            <div className="flex flex-wrap items-center gap-2">
              {onRetry ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="bg-background/85"
                  onClick={() => onRetry(message.nonce!)}
                >
                  <RotateCcwIcon />
                  Retry
                </Button>
              ) : null}
              {onCancel ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => onCancel(message.nonce!)}
                >
                  <XIcon />
                  Cancel
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
        {fromUser && message.seen ? (
          <div className="mt-1.5 flex items-center justify-end gap-1 text-[0.65rem] font-medium text-muted-foreground">
            <CheckCheckIcon className="size-3" />
            Seen
          </div>
        ) : null}
      </div>
    </article>
  )
}
