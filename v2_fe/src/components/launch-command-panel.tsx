/// #1036: copy-paste commands that start an agent in its own tmux session, built
/// from its provider. Options are remembered per agent in this browser, so the
/// flags a person always uses are there next time.

import { useState } from "react"
import { TerminalIcon } from "lucide-react"
import { CopyButton } from "@/components/copy-button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { providerOf } from "@/lib/agent-providers"
import { PROVIDER_FLAGS, attachCommand, cliCommand, launchCommand, type LaunchOptions } from "@/lib/launch-command"
import { updateAgent } from "@/lib/taskflow-api"
import { cn } from "@/lib/utils"

type Remembered = Pick<LaunchOptions, "extraFlags" | "skipPermissions" | "session" | "detached">

const storageKey = (agentId: number) => `taskflow.launch.${agentId}`

function readRemembered(agentId: number): Remembered {
  try {
    const raw = localStorage.getItem(storageKey(agentId))
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (parsed && typeof parsed === "object") {
      const r = parsed as Record<string, unknown>
      return {
        extraFlags: typeof r.extraFlags === "string" ? r.extraFlags : "",
        skipPermissions: r.skipPermissions === true,
        // A resume id is per run, never remembered; fall back to "new".
        session: r.session === "continue" ? "continue" : "new",
        detached: r.detached === true,
      }
    }
  } catch {
    /* unreadable → defaults */
  }
  return { extraFlags: "", skipPermissions: false, session: "new", detached: false }
}

function CommandBlock({ label, command }: { label: string; command: string }) {
  return (
    <div className="grid gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <div className="flex items-start gap-2 rounded-lg border bg-muted/40 p-2">
        <code className="min-w-0 flex-1 font-mono text-xs leading-5 break-all">{command}</code>
        <CopyButton value={command} className="shrink-0" />
      </div>
    </div>
  )
}

const TOGGLE = "inline-flex h-7 items-center rounded-md border px-2 text-xs font-medium transition-colors hover:bg-muted"
const TOGGLE_ON = "border-primary bg-primary/10 text-primary hover:bg-primary/15"

export function LaunchCommandPanel({
  agentId,
  profile,
  projectId,
  provider,
  cwd,
  saveStartCommand = false,
}: {
  agentId: number
  profile: string
  projectId: number
  provider: string | null | undefined
  cwd?: string | null
  /// #1088: also save the composed command to the agent server-side, so
  /// `taskflow start` runs the same line on any machine. Opt-in: the legacy
  /// surfaces keep the browser-only remembering they have today.
  saveStartCommand?: boolean
}) {
  const [opts, setOpts] = useState<Remembered>(() => readRemembered(agentId))
  const [sessionId, setSessionId] = useState("")
  const update = (next: Partial<Remembered>) => {
    const merged = { ...opts, ...next }
    setOpts(merged)
    try {
      const { session, ...rest } = merged
      localStorage.setItem(storageKey(agentId), JSON.stringify({ ...rest, session: session === "continue" ? "continue" : "new" }))
    } catch {
      /* storage full or blocked: the panel still works for this visit */
    }
    if (saveStartCommand) {
      // The saved line is the composed CLI part only: no cwd (run context),
      // no resume-by-id (per-run), no detached flag (a tmux option).
      const composed = cliCommand({ profile, projectId, provider, ...merged })
      if (composed) {
        void updateAgent(agentId, { start_command: composed }).catch(() => {
          /* the browser copy above remains the fallback */
        })
      }
    }
  }
  const p = providerOf(provider)
  const flags = PROVIDER_FLAGS[p.id]
  const command = launchCommand({ profile, projectId, provider, cwd, sessionId, ...opts })
  const sessions: { id: NonNullable<LaunchOptions["session"]>; label: string; show: boolean }[] = [
    { id: "new", label: "New session", show: true },
    { id: "continue", label: "Continue last", show: !!flags.continueLast },
    { id: "resume", label: "Resume by id", show: !!flags.resumeById },
  ]

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {sessions
          .filter((s) => s.show)
          .map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={opts.session === s.id}
              className={cn(TOGGLE, opts.session === s.id && TOGGLE_ON)}
              onClick={() => update({ session: s.id })}
            >
              {s.label}
            </button>
          ))}
        <span className="mx-1 h-4 w-px bg-border" aria-hidden />
        {flags.skipPermissions ? (
          <button
            type="button"
            aria-pressed={!!opts.skipPermissions}
            className={cn(TOGGLE, opts.skipPermissions && TOGGLE_ON)}
            title={flags.skipPermissions}
            onClick={() => update({ skipPermissions: !opts.skipPermissions })}
          >
            Skip permission prompts
          </button>
        ) : null}
        <button
          type="button"
          aria-pressed={!!opts.detached}
          className={cn(TOGGLE, opts.detached && TOGGLE_ON)}
          title="Start it in the background (tmux new -d); attach later with the second command."
          onClick={() => update({ detached: !opts.detached })}
        >
          In background
        </button>
      </div>
      {opts.session === "resume" ? (
        <Input
          value={sessionId}
          onChange={(event) => setSessionId(event.target.value)}
          placeholder="Session id to resume"
          className="h-8 font-mono text-xs"
          spellCheck={false}
        />
      ) : null}
      <Input
        value={opts.extraFlags ?? ""}
        onChange={(event) => update({ extraFlags: event.target.value })}
        placeholder={p.id === "other" ? "The command that starts your agent, e.g. aider --yes" : "Extra flags, e.g. --model opus"}
        className="h-8 font-mono text-xs"
        spellCheck={false}
      />
      {command ? (
        <>
          <CommandBlock label="Start it" command={command} />
          <CommandBlock label="Open its terminal later" command={attachCommand(profile, projectId)} />
          <p className="text-xs text-muted-foreground">
            Runs {p.id === "other" ? "your command" : p.label} in tmux session{" "}
            <code className="rounded bg-muted px-1 py-0.5">{command.split(" -s ")[1]?.split(" ")[0]}</code> as profile{" "}
            <code className="rounded bg-muted px-1 py-0.5">{profile}</code>, so TaskFlow can type messages into it. Needs
            tmux 3.0 or newer. Run it from the repo that holds <code className="rounded bg-muted px-1 py-0.5">.taskflow.json</code>.
          </p>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">Type the command that starts your agent above.</p>
      )}
    </div>
  )
}

/// The panel in a dialog, for the agent list's "Run" button.
export function LaunchCommandDialog({
  open,
  onOpenChange,
  agentName,
  ...panel
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  agentName: string
} & Parameters<typeof LaunchCommandPanel>[0]) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <TerminalIcon className="size-4 text-primary" />
            Start {agentName}
          </DialogTitle>
          <DialogDescription>Copy one line into a terminal. Pick the options you want first.</DialogDescription>
        </DialogHeader>
        <LaunchCommandPanel {...panel} />
      </DialogContent>
    </Dialog>
  )
}
