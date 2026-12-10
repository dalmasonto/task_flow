/// #1493 (append-only): the body of a mirrored terminal — the session's full
/// history (rows that scrolled off the agent's screen, never deleted) with the
/// live screen below it, and "Load earlier" to page further back. Shared by
/// the chat terminal and the agent page's terminal; each keeps its own scroll
/// container and passes it in so loading older rows doesn't jump the view.
///
/// Everything wraps: a terminal wider than the panel reads down, never
/// sideways (no horizontal scroll anywhere).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import { HistoryIcon } from "lucide-react"

import { AnsiText } from "@/components/chat/ansi-text"
import { Button } from "@/components/ui/button"
import { fetchEarlierTerminalFrames } from "@/lib/taskflow-api"
import { composeTranscript, oldestHistorySequence } from "@/lib/terminal-frames"
import { cn } from "@/lib/utils"
import type { TerminalLine } from "@/lib/workspace-view"

/// Wrap long rows instead of scrolling sideways; break anywhere so an
/// unbroken run (a URL, a box-drawing rule) can't force a horizontal scroll.
const TERMINAL_WRAP = "whitespace-pre-wrap [overflow-wrap:anywhere]"

/// Older history pages for ONE session, loaded on demand. The body is keyed
/// by session id, so switching sessions remounts with fresh state.
function useEarlierFrames(sessionId: number | null, liveHistory: TerminalLine[], enabled: boolean) {
  const [earlier, setEarlier] = useState<TerminalLine[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(enabled && sessionId != null)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)

  const fetchPage = useCallback(
    async (before: number | null) => {
      if (sessionId == null || !enabled) return
      try {
        const page = await fetchEarlierTerminalFrames(sessionId, before)
        if (!alive.current) return
        const rows: TerminalLine[] = page.frames.map((f) => ({ stream: f.stream, content: f.content, id: f.id, sequence: f.sequence }))
        setEarlier((prev) => [...rows, ...prev])
        setHasMore(page.hasMore)
      } catch (e) {
        if (alive.current) setError(e instanceof Error ? e.message : "Couldn't load earlier output.")
      } finally {
        if (alive.current) setLoading(false)
      }
    },
    [sessionId, enabled],
  )

  const load = (before: number | null) => {
    setLoading(true)
    setError(null)
    void fetchPage(before)
  }

  // On mount, pull the newest page of history older than the live window, so
  // the watcher sees what happened before — not just what arrived since the
  // page loaded.
  const liveOldest = oldestHistorySequence(liveHistory)
  const liveOldestRef = useRef(liveOldest)
  useLayoutEffect(() => {
    liveOldestRef.current = liveOldest
  })
  useEffect(() => {
    alive.current = true
    void fetchPage(liveOldestRef.current)
    return () => {
      alive.current = false
    }
  }, [fetchPage])

  return { earlier, hasMore, loading, error, load }
}

export function TerminalHistoryBody({
  frames,
  sessionId,
  scrollRef,
  variant,
  loadHistory = true,
}: {
  /// The session's live frames (history rows and snapshots), from the workspace.
  frames: TerminalLine[]
  sessionId: number | null
  scrollRef: RefObject<HTMLDivElement | null>
  variant: "chat" | "panel"
  /// False for small previews (room panel, agent cards): live window only, no
  /// history fetch per card.
  loadHistory?: boolean
}) {
  const liveHistory = useMemo(() => composeTranscript(frames).history, [frames])
  const { earlier, hasMore, loading, error, load } = useEarlierFrames(sessionId, liveHistory, loadHistory)
  const { history, screen } = useMemo(() => composeTranscript(frames, earlier), [frames, earlier])

  // Keep the reader's place when older rows are prepended above them.
  const anchor = useRef<{ height: number; top: number } | null>(null)
  const loadEarlier = () => {
    const el = scrollRef.current
    if (el) anchor.current = { height: el.scrollHeight, top: el.scrollTop }
    load(oldestHistorySequence(history))
  }
  useLayoutEffect(() => {
    const el = scrollRef.current
    const a = anchor.current
    if (!el || !a) return
    el.scrollTop = a.top + (el.scrollHeight - a.height)
    anchor.current = null
  }, [earlier, scrollRef])

  const streamClass = (stream: string) =>
    variant === "chat"
      ? cn(stream === "stderr" && "text-rose-400", stream === "system" && "text-zinc-500 italic", stream === "stdin" && "text-emerald-300")
      : cn(stream === "stderr" && "text-rose-400", stream === "system" && "italic text-[oklch(0.7_0.03_238)]", stream === "stdin" && "text-emerald-300")

  return (
    <>
      {hasMore || loading || error ? (
        <div className="mb-2 flex items-center justify-center gap-2">
          {error ? <span className="text-xs text-rose-400">{error}</span> : null}
          {hasMore || error ? (
            <Button size="sm" variant="ghost" className="h-7 text-xs text-zinc-400 hover:text-zinc-100" disabled={loading} onClick={loadEarlier}>
              <HistoryIcon />
              {loading ? "Loading…" : "Load earlier output"}
            </Button>
          ) : loading ? (
            <span className="text-xs text-zinc-500">Loading earlier output…</span>
          ) : null}
        </div>
      ) : null}
      {history.map((f, i) => (
        <div key={f.id ?? `h${i}`} className={cn(TERMINAL_WRAP, streamClass(f.stream))}>
          {f.stream === "stdin" ? <span className="text-emerald-500">{variant === "chat" ? "❯ " : "$ "}</span> : null}
          <AnsiText text={f.content || " "} />
        </div>
      ))}
      {screen ? (
        <pre className={cn("font-mono", TERMINAL_WRAP, history.length > 0 && "mt-1 border-t border-dashed border-white/10 pt-1")}>
          <AnsiText text={screen.content} />
        </pre>
      ) : null}
      {!screen && history.length === 0 && !loading ? <p className="text-zinc-500">Waiting for the first frame…</p> : null}
    </>
  )
}
