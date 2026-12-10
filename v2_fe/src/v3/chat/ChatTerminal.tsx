/// An agent's live terminal, filling the conversation area of its DM (as v2
/// did): a real terminal window rather than a log box. The screen follows the
/// tail unless you scroll up; a line typed at the prompt goes to the pane as
/// keystrokes (not a chat message); with the line empty, arrows, Esc, Tab and
/// Enter pass straight through, so answering a TUI menu feels like a terminal.
import { useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react"
import { ArrowDownIcon, EyeIcon, MessageSquareIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { sendTerminalKey, sendTerminalText } from "@/lib/taskflow-api"
import { cn } from "@/lib/utils"
import type { AgentTerminalSessionView } from "@/lib/workspace-view"
import { AnsiText } from "@/components/chat/ansi-text"
import { transcriptAfterSnapshot } from "@/lib/terminal-frames"

/// #180: the longest line the server accepts.
const MAX_LINE = 1000

/// Keys the server allowlists, as tmux names. Digits answer numbered menus.
const KEYS: { label: string; key: string; title?: string }[] = [
  { label: "Esc", key: "Escape" },
  { label: "Tab", key: "Tab" },
  { label: "↑", key: "Up", title: "Up" },
  { label: "↓", key: "Down", title: "Down" },
  { label: "←", key: "Left", title: "Left" },
  { label: "→", key: "Right", title: "Right" },
  { label: "Space", key: "Space" },
  { label: "⌫", key: "BSpace", title: "Backspace" },
  { label: "Enter", key: "Enter" },
]
const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"]

/// Keys that pass through from the prompt while its line is empty.
const PASS: Record<string, string> = { ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", Escape: "Escape", Tab: "Tab", Enter: "Enter", Backspace: "BSpace" }

function statusTone(s: AgentTerminalSessionView) {
  if (s.status === "Awaiting input") return { dot: "bg-amber-400", text: "text-amber-300", label: "Waiting for input" }
  if (s.connected) return { dot: "bg-emerald-400 animate-pulse motion-reduce:animate-none", text: "text-emerald-300", label: "Live" }
  // Frames but no live session: the last screen it sent, not a live one.
  return { dot: "bg-zinc-500", text: "text-zinc-400", label: s.hasStream ? `Not connected · ${s.updated}` : s.status || "Offline" }
}

export function ChatTerminal({
  session,
  sessions,
  onSelectSession,
  canDrive,
  onBackToChat,
}: {
  session: AgentTerminalSessionView | undefined
  /// #1493: every session this agent has here, for the picker in the title bar.
  sessions?: AgentTerminalSessionView[]
  onSelectSession?: (sessionId: number | null) => void
  canDrive: boolean
  onBackToChat: () => void
}) {
  const screen = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [pinned, setPinned] = useState(true)
  const [line, setLine] = useState("")
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const frames = session?.frames
  // A snapshot frame is a whole screen (a full-screen TUI); only the newest counts.
  const snapshot = useMemo(() => {
    for (let i = (frames?.length ?? 0) - 1; i >= 0; i -= 1) if (frames![i]?.stream === "snapshot") return frames![i]!
    return null
  }, [frames])
  // #1493: diff appends after the keyframe continue its transcript.
  const afterSnapshot = useMemo(() => transcriptAfterSnapshot(frames ?? []).after, [frames])

  useLayoutEffect(() => {
    const el = screen.current
    if (el && pinned) el.scrollTop = el.scrollHeight
  }, [frames?.length, snapshot?.content, pinned])

  // #1493: only a CONNECTED session can be driven — a past session with
  // retained frames is read-only history, however much stream it keeps.
  const live = !!session?.connected
  const drive = canDrive && live

  const press = (key: string) => {
    if (!session) return
    setError(null)
    void sendTerminalKey(session.agentId, key).catch((e) => setError(e instanceof Error ? e.message : "Couldn't send the key."))
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const text = line.trim()
    if (!session || !text || sending) return
    setError(null)
    setSending(true)
    sendTerminalText(session.agentId, text)
      .then(() => setLine(""))
      .catch((err) => setError(err instanceof Error ? err.message : "Couldn't send that line."))
      .finally(() => setSending(false))
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (line !== "" || !PASS[e.key] || e.altKey || e.metaKey || e.ctrlKey) return
    e.preventDefault()
    press(PASS[e.key]!)
  }

  if (!session) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="max-w-sm text-sm text-muted-foreground">No terminal mirror for this agent yet. It appears when the agent runs inside tmux with TaskFlow connected.</p>
        <Button variant="outline" size="sm" onClick={onBackToChat}>
          <MessageSquareIcon />
          Back to the chat
        </Button>
      </div>
    )
  }

  const tone = statusTone(session)
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-muted/30 p-2 sm:p-3">
      <div className="dark flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 text-zinc-200 shadow-lg">
        {/* Title bar */}
        <div className="flex shrink-0 items-center gap-3 border-b border-zinc-800 bg-zinc-900/80 px-3 py-2">
          <span className="flex gap-1.5" aria-hidden>
            <span className="size-2.5 rounded-full bg-zinc-700" />
            <span className="size-2.5 rounded-full bg-zinc-700" />
            <span className="size-2.5 rounded-full bg-zinc-700" />
          </span>
          <div className="min-w-0 flex-1 text-center">
            <p className="truncate font-mono text-xs text-zinc-300">
              <span className="font-medium text-zinc-100">{session.agent}</span>
              {session.cwd ? <span className="text-zinc-500"> — {session.cwd}</span> : null}
            </p>
          </div>
          {sessions && sessions.length > 1 && session.sessionId != null && onSelectSession ? (
            <Select
              items={Object.fromEntries(
                sessions.map((s) => [
                  String(s.sessionId ?? ""),
                  `${s.connected ? "Live" : s.hasStream ? "Past session" : "Idle"} · ${s.updated}`,
                ]),
              )}
              value={String(session.sessionId)}
              onValueChange={(v) => v && onSelectSession(Number(v))}
            >
              <SelectTrigger className="h-7 w-44 shrink-0 border-zinc-700 bg-zinc-800 text-xs text-zinc-200" aria-label="Terminal session" title="Which of this agent's sessions to watch (past sessions are frozen, read-only)">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {sessions.map((s) => (
                  <SelectItem key={s.sessionId ?? "none"} value={String(s.sessionId ?? "")}>
                    {s.connected ? "Live" : s.hasStream ? "Past session" : "Idle"} · {s.updated}
                    {s.sessionIdentifier ? <span className="block font-mono text-[10px] text-muted-foreground">{s.sessionIdentifier}</span> : null}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <span className={cn("inline-flex items-center gap-1.5 text-xs", tone.text)}>
            <span className={cn("size-1.5 rounded-full", tone.dot)} aria-hidden />
            {tone.label}
          </span>
        </div>

        {/* Screen */}
        <div className="relative min-h-0 flex-1">
          <div
            ref={screen}
            onScroll={(e) => {
              const el = e.currentTarget
              setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 48)
            }}
            onClick={() => drive && window.getSelection()?.isCollapsed && input.current?.focus()}
            className="absolute inset-0 overflow-auto px-4 py-3 font-mono text-[13px] leading-5 [scrollbar-color:var(--color-zinc-700)_transparent]"
            role="log"
            aria-label={`${session.agent}'s terminal`}
          >
            {snapshot ? (
              <pre className="font-mono whitespace-pre"><AnsiText text={snapshot.content} /></pre>
            ) : null}
            {afterSnapshot.length ? (
              afterSnapshot.map((f, i) => (
                <div key={i} className={cn("break-words whitespace-pre-wrap", f.stream === "stderr" && "text-rose-400", f.stream === "system" && "text-zinc-500 italic", f.stream === "stdin" && "text-emerald-300")}>
                  {f.stream === "stdin" ? <span className="text-emerald-500">❯ </span> : null}
                  <AnsiText text={f.content || " "} />
                </div>
              ))
            ) : !snapshot ? (
              <p className="text-zinc-500">Waiting for the first frame…</p>
            ) : null}
          </div>
          {!pinned ? (
            <Button size="sm" variant="secondary" className="absolute right-4 bottom-3 shadow-md" onClick={() => setPinned(true)}>
              <ArrowDownIcon />
              Latest
            </Button>
          ) : null}
        </div>

        {/* Prompt + keys */}
        {canDrive ? (
          <div className="shrink-0 border-t border-zinc-800 bg-zinc-900/60">
            <form onSubmit={submit} className="flex items-center gap-2 px-3 py-2">
              <span className="font-mono text-sm text-emerald-400" aria-hidden>
                ❯
              </span>
              <input
                ref={input}
                value={line}
                onChange={(e) => setLine(e.target.value)}
                onKeyDown={onKey}
                disabled={!drive}
                maxLength={MAX_LINE}
                spellCheck={false}
                autoComplete="off"
                placeholder={drive ? "Type a command or reply, Enter to send. Empty line: arrows, Esc, Tab pass through." : "The terminal isn't live"}
                aria-label="Type into the agent's terminal"
                className="min-w-0 flex-1 bg-transparent font-mono text-sm text-zinc-100 outline-none placeholder:text-zinc-500 disabled:cursor-not-allowed"
              />
              <Button type="submit" size="sm" variant="secondary" disabled={!drive || sending || !line.trim()}>
                Send
              </Button>
            </form>
            <div className="flex flex-wrap items-center gap-1 px-3 pb-2">
              {KEYS.map((k) => (
                <button key={k.key} type="button" disabled={!drive} onClick={() => press(k.key)} title={`Send ${k.title ?? k.label}`} className="h-7 min-w-7 rounded-md border border-zinc-700 bg-zinc-800/60 px-2 font-mono text-xs text-zinc-300 hover:bg-zinc-700 hover:text-zinc-100 disabled:opacity-40">
                  {k.label}
                </button>
              ))}
              <span className="mx-1 h-4 w-px bg-zinc-700" aria-hidden />
              {DIGITS.map((d) => (
                <button key={d} type="button" disabled={!drive} onClick={() => press(d)} title={`Send ${d}`} className="size-7 rounded-md border border-zinc-800 font-mono text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40">
                  {d}
                </button>
              ))}
            </div>
            {error ? <p className="px-3 pb-2 text-xs text-rose-400">{error}</p> : null}
          </div>
        ) : (
          <p className="flex shrink-0 items-center gap-2 border-t border-zinc-800 px-3 py-2 text-xs text-zinc-400">
            <EyeIcon className="size-3.5" />
            You&apos;re watching. Only the project&apos;s owners and admins, or the person who added this agent, can type here.
          </p>
        )}
      </div>
    </div>
  )
}
