/// The on-canvas comment box (#1060): pick an element with the Comment tool and
/// this opens AT the element — what should change, just here or everywhere,
/// which agent, Send. One step, replacing the old write → tick → pick agent →
/// "Send to agent (n)" flow in the Inspector.
///
/// It is drawn by the app over the canvas, never inside the page preview: the
/// preview is a sandboxed iframe that only reports the element's rect. The box
/// is positioned from that rect in SCREEN space (so it does not shrink with the
/// zoom), flips to whichever side has room, and is clamped inside the canvas.
/// Below 768 px it is a bottom sheet instead.

import { useEffect, useMemo, useRef, useState } from "react"
import { SendIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import {
  createDesignComment,
  dispatchDesignComments,
  type CommentScope,
  type DesignAgent,
  type DesignComment,
  type DesignManifest,
} from "@/lib/design-api"
import { cn } from "@/lib/utils"

import type { SelectionState } from "./design-selection"
import { BOX_W, boxMode, placeCommentBox, type ScreenRect } from "./canvas-comment-place"

export function CanvasCommentBox({
  projectId,
  selection,
  anchor,
  container,
  manifest,
  agents,
  agentId,
  onAgentChange,
  onClose,
  onDone,
}: {
  projectId: number
  selection: SelectionState
  /** The element's rect in the canvas container's pixels, or null when it is
   *  scrolled out of view (the box then hides, keeping its draft). */
  anchor: ScreenRect | null
  container: { width: number; height: number }
  manifest: DesignManifest | null
  agents: DesignAgent[]
  agentId: number | null
  onAgentChange: (id: number) => void
  onClose: () => void
  /** A comment was saved; `sent` says whether it also went to an agent. */
  onDone: (comment: DesignComment, sent: boolean) => void
}) {
  const [body, setBody] = useState("")
  const [scope, setScope] = useState<CommentScope>("instance")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textRef = useRef<HTMLTextAreaElement>(null)
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.innerWidth < 768)

  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < 768)
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [])
  useEffect(() => {
    textRef.current?.focus()
  }, [selection.elementPath, selection.route])

  const usage = useMemo(
    () => (selection.component ? manifest?.components.find((c) => c.name === selection.component) ?? null : null),
    [manifest, selection.component],
  )
  const pages = usage?.usedOn.length ?? 0

  const save = async (send: boolean) => {
    const text = body.trim()
    if (!text || busy) return
    setBusy(true)
    setError(null)
    try {
      const comment = await createDesignComment(projectId, {
        page_path: selection.route,
        component_name: selection.component,
        element_path: selection.elementPath,
        src_ref: selection.srcRef,
        viewport: selection.viewport,
        rect: selection.rect,
        snippet: selection.snippet,
        body: text,
        scope,
      })
      if (send && agentId) await dispatchDesignComments(projectId, [comment.id], agentId)
      setBody("")
      onDone(comment, send && !!agentId)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the comment.")
    } finally {
      setBusy(false)
    }
  }

  const mode = boxMode(anchor, narrow)
  const place = mode === "floating" && anchor ? placeCommentBox(anchor, container) : null

  return (
    <div
      role="dialog"
      aria-label={`Comment on ${selection.tag}`}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation()
          onClose()
        }
      }}
      // Hidden, not unmounted, while its element is out of view: the draft and
      // scope survive a pan or zoom (Codex's review of #1060).
      hidden={mode === "hidden"}
      className={cn(
        "z-40 border bg-popover text-popover-foreground shadow-xl",
        mode === "sheet" ? "fixed inset-x-0 bottom-0 rounded-t-2xl p-4 pb-6" : "absolute rounded-xl p-3",
      )}
      style={place ? { left: place.left, top: place.top, width: BOX_W } : undefined}
    >
      {narrow ? <span className="mx-auto -mt-1 mb-3 block h-1 w-10 rounded-full bg-border" aria-hidden="true" /> : null}
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate font-mono">
          {selection.component ? `${selection.component} › ` : ""}
          {selection.tag}
        </span>
        <button type="button" onClick={onClose} className="rounded p-0.5 hover:bg-muted" aria-label="Close">
          <XIcon className="size-3.5" />
        </button>
      </div>
      <Textarea
        ref={textRef}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault()
            void save(true)
          }
        }}
        placeholder="What should change?"
        rows={3}
        className="mt-2 field-sizing-fixed resize-none"
      />
      <div className="mt-2 inline-flex rounded-md border p-0.5 text-xs" role="radiogroup" aria-label="Scope">
        <button
          type="button"
          role="radio"
          aria-checked={scope === "instance"}
          onClick={() => setScope("instance")}
          className={cn("rounded px-2 py-1", scope === "instance" ? "bg-accent font-medium" : "text-muted-foreground")}
        >
          Just here
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={scope === "component"}
          disabled={!usage}
          onClick={() => setScope("component")}
          title={usage ? `Changes ${usage.name} on every page that uses it` : "Not inside a shared component"}
          className={cn(
            "rounded px-2 py-1 disabled:opacity-50",
            scope === "component" ? "bg-accent font-medium" : "text-muted-foreground",
          )}
        >
          {usage ? `All ${pages} page${pages === 1 ? "" : "s"}` : "Everywhere"}
        </button>
      </div>
      <label className="mt-2 flex items-center gap-2 text-xs">
        <span className="text-muted-foreground">To</span>
        <select
          className="h-7 min-w-0 flex-1 rounded-md border bg-background px-1.5"
          value={agentId ?? ""}
          onChange={(e) => e.target.value && onAgentChange(Number(e.target.value))}
        >
          {agents.length === 0 ? <option value="">No agents linked</option> : null}
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.display_name}
            </option>
          ))}
        </select>
      </label>
      {error ? <p className="mt-2 text-xs text-destructive">{error}</p> : null}
      <div className="mt-2 flex items-center gap-2">
        <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" disabled={!body.trim() || busy} onClick={() => void save(false)}>
          Add to batch
        </Button>
        <Button size="sm" className="ml-auto h-8 gap-1.5" disabled={!body.trim() || busy || !agentId} onClick={() => void save(true)}>
          <SendIcon className="size-3.5" />
          Send
        </Button>
      </div>
      {!narrow ? <p className="mt-1.5 text-[11px] text-muted-foreground">Ctrl Enter sends. Esc closes.</p> : null}
    </div>
  )
}
