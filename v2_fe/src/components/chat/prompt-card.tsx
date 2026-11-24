import { CheckIcon, ChevronDownIcon } from "lucide-react"
import { QuestionBeacon } from "@/components/chat/structured-question"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { type TaskflowWorkspace } from "@/lib/taskflow-api"
import { useEffect, useMemo, useState, type ReactNode } from "react"


/// Child route element for /dashboard/agents/:conversationId. Reads the resolved
/// conversation + handlers from the layout's <Outlet/> context and renders the
/// message thread, composer, and the agent-DM-aware minimizable terminal. When
/// the route param doesn't resolve to a real chat it falls back to the empty
/// state, so a stale or hand-typed id never renders a broken conversation.

/// One option as stored in a prompt's `options_json`.
export type AgentPromptOption = { number: number; label: string; description?: string; preview?: string; isOther?: boolean }


/// One question and its options.
export type AgentPromptQuestion = { question: string; kind: string; options: AgentPromptOption[] }


/// The questions a prompt is asking, in either stored shape.
///
/// `AskUserQuestion` accepts SEVERAL questions per call. Rows written before
/// that was supported hold a bare option list for one question, and they are
/// still in the table — reading one must keep working, because an unrenderable
/// prompt leaves its agent blocked with no way to answer.
function parsePromptQuestions(
  optionsJson: string,
  fallbackKind: string,
  fallbackQuestion: string
): AgentPromptQuestion[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(optionsJson)
  } catch {
    return []
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return []

  // The discriminator is a nested `options` array: the set shape wraps each
  // question, the legacy shape IS the option list.
  const isSet = parsed.every((e) => typeof e === "object" && e !== null && "options" in e)
  if (!isSet) {
    return [{ question: fallbackQuestion, kind: fallbackKind, options: parsed as AgentPromptOption[] }]
  }
  return (parsed as Array<Partial<AgentPromptQuestion>>)
    .map((e) => ({
      question: typeof e.question === "string" ? e.question : fallbackQuestion,
      kind: typeof e.kind === "string" ? e.kind : "single",
      options: Array.isArray(e.options) ? e.options : [],
    }))
    .filter((q) => q.options.length > 0)
}


/// Where an unsent selection is kept across a reload.
///
/// The QUESTION already survives a refresh — prompts are server rows and the
/// workspace refetches pending ones on load. What did not survive was a
/// half-made choice, which matters more now that answering is a deliberate
/// submit and a prompt can carry several questions: answer two of three, hit
/// refresh, lose both.
///
/// Deliberately NOT a persisted copy of the question itself. The server owns
/// that, and a local duplicate goes stale in a nasty way — the agent is
/// cancelled or someone answers from another tab, and this client would still
/// render a live question against a prompt that no longer exists.
export const PROMPT_DRAFT_PREFIX = "taskflow.promptDraft."


function loadPromptDraft(promptId: number, questionCount: number): number[][] | null {
  try {
    const raw = window.localStorage.getItem(`${PROMPT_DRAFT_PREFIX}${promptId}`)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    // A draft saved against a DIFFERENT set of questions must not be applied —
    // the prompt was re-reported with a new shape and the indexes would no
    // longer line up with the questions on screen.
    if (!Array.isArray(parsed) || parsed.length !== questionCount) return null
    return parsed.map((set) => (Array.isArray(set) ? set.filter((n) => typeof n === "number") : []))
  } catch {
    return null
  }
}


function savePromptDraft(promptId: number, sets: number[][]): void {
  try {
    window.localStorage.setItem(`${PROMPT_DRAFT_PREFIX}${promptId}`, JSON.stringify(sets))
  } catch {
    // A full or disabled store must never break answering the question.
  }
}


function clearPromptDraft(promptId: number): void {
  try {
    window.localStorage.removeItem(`${PROMPT_DRAFT_PREFIX}${promptId}`)
  } catch {
    /* nothing to recover from */
  }
}


/// The yellow box above the composer: a question the agent is BLOCKED on.
///
/// This is not a notification — the agent is stopped at a keypress until someone
/// answers, so it is rendered where a reply would be typed, in the one place the
/// human is already looking.
export function AgentPromptCard({
  prompt,
  onAnswer,
  onDismiss,
  readOnly = false,
}: {
  prompt: TaskflowWorkspace["agentPrompts"][number]
  /// #1127: answering or dismissing drives the agent's terminal, which only
  /// its project's owners and admins and the human who linked it may do. For
  /// anyone else the card shows the question and says who can answer.
  readOnly?: boolean
  onAnswer: (promptId: number, answers: number[][], cancel?: boolean, texts?: (string | null)[]) => Promise<void>
  /// Clear the card WITHOUT answering — for a question the agent's own terminal
  /// already resolved. See `dismiss` below.
  onDismiss: (promptId: number) => Promise<void>
}) {
  const [pending, setPending] = useState(false)
  const [dismissing, setDismissing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const questions = useMemo(
    () => parsePromptQuestions(prompt.options_json, prompt.kind, prompt.question),
    [prompt.options_json, prompt.kind, prompt.question]
  )

  // One selection set per question, positionally aligned with `questions`,
  // seeded from any draft left by a previous visit.
  const [selected, setSelected] = useState<number[][]>(
    () => loadPromptDraft(prompt.id, questions.length) ?? questions.map(() => [])
  )

  // One Other-text value per question, "" where none. Indexed like `questions`.
  const [texts, setTexts] = useState<string[]>(() => questions.map(() => ""))

  // Persist every change, so a reload mid-answer does not discard the work.
  useEffect(() => {
    if (selected.some((set) => set.length > 0)) savePromptDraft(prompt.id, selected)
  }, [prompt.id, selected])

  const toggle = (qIndex: number, number: number) => {
    setError(null)
    // Single-select: picking a listed option clears any Other text, so the two
    // can't both count (the effective answer must be exactly one).
    if (questions[qIndex]?.kind !== "multi") {
      setTexts((cur) => cur.map((t, i) => (i === qIndex ? "" : t)))
    }
    setSelected((current) =>
      current.map((set, i) => {
        if (i !== qIndex) return set
        // Radio vs checkbox, mirroring how the agent's own terminal behaves.
        return questions[i]?.kind === "multi"
          ? set.includes(number)
            ? set.filter((n) => n !== number)
            : [...set, number].sort((a, b) => a - b)
          : [number]
      })
    )
  }

  // Effective selection per question: the toggled numbers, plus the Other
  // option's number when its text box is non-empty. A filled Other box counts
  // as picking Other even if the human never clicked it.
  const effective = questions.map((q, i) => {
    const other = q.options.find((o) => o.isOther)
    const hasText = Boolean(other && (texts[i] ?? "").trim())
    // Single-select (#30): exactly ONE answer. A filled Other box IS the answer
    // and supersedes any picked option; otherwise the picked option stands.
    if (q.kind !== "multi") {
      if (hasText) return [other!.number]
      return [...(selected[i] ?? [])]
    }
    // Multi-select: a filled Other box counts as an extra pick.
    const picks = [...(selected[i] ?? [])]
    if (hasText && !picks.includes(other!.number)) picks.push(other!.number)
    return picks.sort((a, b) => a - b)
  })

  // The agent is woken once, with the whole set. Answering questions one at a
  // time would replay digits into a screen the terminal has already left.
  const complete = questions.length > 0 && effective.every((set) => set.length > 0)

  const submit = async (cancel = false) => {
    if (!complete || pending) return
    setPending(true)
    setError(null)
    try {
      await onAnswer(prompt.id, effective, cancel, texts.map((t) => (t.trim() ? t : null)))
      // Answered: the draft has served its purpose and would otherwise be
      // re-applied if this prompt id were ever rendered again.
      clearPromptDraft(prompt.id)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not answer.")
      setPending(false)
    }
  }

  /// Clear this card without answering it.
  ///
  /// The case this exists for: the question was resolved IN THE AGENT'S TERMINAL
  /// (answered at the keyboard, or timed out) and the agent's own watcher missed
  /// it, so the row is stuck `pending`. While a prompt is pending the agent's
  /// message queue is HELD (#127 — text typed into a pane waiting on a prompt
  /// corrupts the answer), so that stuck row silently blocks every message for
  /// that agent, for ever.
  ///
  /// Deliberately NOT the "Cancel" button further down, which is the terminal's
  /// own review-screen Cancel and travels WITH the answers: that one types keys
  /// into the agent's terminal. This one types nothing anywhere — it just clears
  /// the card and re-opens the agent's message queue.
  const dismiss = async () => {
    if (dismissing || pending) return
    setDismissing(true)
    setError(null)
    try {
      await onDismiss(prompt.id)
      clearPromptDraft(prompt.id)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not dismiss.")
      setDismissing(false)
    }
  }

  // One question at a time: a set of three with descriptions ran past the
  // screen and buried the conversation. Picking a single-choice option moves
  // on to the next unanswered question by itself.
  const [step, setStep] = useState(0)
  const [collapsed, setCollapsed] = useState(false)
  const current = Math.min(step, Math.max(0, questions.length - 1))
  const pick = (qIndex: number, number: number) => {
    toggle(qIndex, number)
    if (questions[qIndex]?.kind !== "multi" && qIndex < questions.length - 1) setTimeout(() => setStep(qIndex + 1), 150)
  }

  /// "Answered in the terminal? Clear this card": types nothing anywhere, only
  /// clears the card and re-opens the agent's held message queue (#127).
  const dismissLink = (
    <button
      type="button"
      disabled={dismissing || pending}
      onClick={() => void dismiss()}
      title="Use this when the question was already answered in the agent's terminal. It types nothing into the terminal; it clears this card and re-opens the agent's message queue, which is held while a question is pending."
      className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline disabled:opacity-50"
    >
      {dismissing ? "Clearing…" : "Answered in the terminal? Clear this card"}
    </button>
  )

  const shell = (body: ReactNode, footer: ReactNode) => (
    <section aria-label="Question from the agent" className="mb-3 overflow-hidden rounded-xl border border-primary/30 bg-card shadow-sm ring-1 ring-primary/10">
      <header className="flex items-center gap-2 border-b border-border bg-primary/5 px-3 py-2">
        {readOnly ? null : <QuestionBeacon />}
        <p className="min-w-0 flex-1 truncate text-sm font-medium">
          {readOnly ? "The agent is waiting on an answer" : "The agent is waiting on you"}
          {collapsed && questions[current] ? <span className="font-normal text-muted-foreground">: {questions[current].question}</span> : null}
        </p>
        {questions.length > 1 && !collapsed ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            Question {current + 1} of {questions.length}
          </span>
        ) : null}
        <Button type="button" size="icon-sm" variant="ghost" aria-label={collapsed ? "Expand the question" : "Minimise the question"} aria-expanded={!collapsed} onClick={() => setCollapsed((c) => !c)}>
          <ChevronDownIcon className={cn("transition-transform", collapsed && "rotate-180")} />
        </Button>
      </header>
      {collapsed ? null : (
        <>
          <div className="max-h-[45vh] overflow-y-auto px-3 py-3">{body}</div>
          <footer className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border bg-muted/30 px-3 py-2">{footer}</footer>
        </>
      )}
      {error ? <p className="px-3 pb-2 text-xs text-destructive">{error}</p> : null}
    </section>
  )

  // #48: a prompt with no options is a tool-approval screen that could not be
  // read with certainty; it is answered in the terminal, and can be cleared.
  if (!questions.length) {
    return shell(
      <>
        <p className="text-sm break-words whitespace-pre-wrap">{prompt.question}</p>
        <p className="mt-2 text-xs text-muted-foreground">Answer this in the agent&apos;s terminal: its on-screen options couldn&apos;t be read, so they aren&apos;t offered here.</p>
      </>,
      readOnly ? <span className="text-xs text-muted-foreground">Only the project&apos;s owners and admins, or the person who added this agent, can answer.</span> : dismissLink
    )
  }

  const q = questions[current]!
  const multi = q.kind === "multi"
  const body = (
    <>
      {questions.length > 1 ? (
        <div className="mb-3 flex gap-1" role="tablist" aria-label="Questions">
          {questions.map((_, i) => (
            <button
              key={i}
              type="button"
              role="tab"
              aria-selected={i === current}
              aria-label={`Question ${i + 1}${effective[i]?.length ? ", answered" : ""}`}
              onClick={() => setStep(i)}
              className={cn("h-1.5 flex-1 rounded-full transition-colors", i === current ? "bg-primary" : effective[i]?.length ? "bg-primary/40" : "bg-muted")}
            />
          ))}
        </div>
      ) : null}
      <p className="text-sm font-medium break-words whitespace-pre-wrap">{q.question}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{multi ? "Choose all that apply." : "Choose one."}</p>
      <div className="mt-3 grid gap-1.5" role={multi ? "group" : "radiogroup"} aria-label={q.question}>
        {q.options.map((option) => {
          const active = selected[current]?.includes(option.number) ?? false
          if (option.isOther) {
            return (
              <label key={option.number} className="block rounded-lg border border-dashed border-border px-3 py-2">
                <span className="mb-1 block text-xs text-muted-foreground">{option.label}</span>
                <textarea
                  value={texts[current] ?? ""}
                  disabled={pending || readOnly}
                  rows={2}
                  placeholder="Type your own answer…"
                  onChange={(e) => {
                    setError(null)
                    setTexts((cur) => cur.map((t, i) => (i === current ? e.target.value : t)))
                    if (!multi && e.target.value.trim()) setSelected((cur) => cur.map((set, i) => (i === current ? [] : set)))
                  }}
                  className="w-full resize-y rounded-md border border-input bg-background px-2 py-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                />
              </label>
            )
          }
          return (
            <button
              key={option.number}
              type="button"
              role={multi ? "checkbox" : "radio"}
              aria-checked={active}
              disabled={pending || readOnly}
              onClick={() => pick(current, option.number)}
              className={cn(
                "group flex w-full items-start gap-3 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors disabled:cursor-default",
                active ? "border-primary bg-primary/5" : "border-border hover:border-primary/40 hover:bg-muted/40 disabled:hover:border-border disabled:hover:bg-transparent",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "mt-0.5 flex size-4 shrink-0 items-center justify-center border transition-colors",
                  multi ? "rounded" : "rounded-full",
                  active ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/40 bg-background",
                )}
              >
                {active ? multi ? <CheckIcon className="size-3" /> : <span className="size-1.5 rounded-full bg-primary-foreground" /> : null}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-medium">{option.label}</span>
                {option.description ? <span className="mt-0.5 block text-xs text-muted-foreground">{option.description}</span> : null}
                {/* Only the chosen option's preview: they are often long. */}
                {option.preview && active ? (
                  <span className="mt-2 block overflow-x-auto rounded-md border bg-muted/60 p-2 font-mono text-[11px] leading-relaxed whitespace-pre text-foreground">{option.preview}</span>
                ) : null}
              </span>
              <kbd className="shrink-0 rounded border border-border px-1.5 font-mono text-[11px] text-muted-foreground">{option.number}</kbd>
            </button>
          )
        })}
      </div>
    </>
  )

  const footer = readOnly ? (
    <span className="text-xs text-muted-foreground">Only the project&apos;s owners and admins, or the person who added this agent, can answer.</span>
  ) : (
    <>
      {questions.length > 1 && current > 0 ? (
        <Button type="button" size="sm" variant="ghost" onClick={() => setStep(current - 1)}>
          Back
        </Button>
      ) : null}
      {questions.length > 1 && current < questions.length - 1 ? (
        <Button type="button" size="sm" variant="outline" disabled={!effective[current]?.length} onClick={() => setStep(current + 1)}>
          Next
        </Button>
      ) : (
        <Button type="button" size="sm" disabled={!complete || pending} onClick={() => void submit()}>
          {pending ? "Sending…" : questions.length > 1 ? "Submit answers" : "Send answer"}
        </Button>
      )}
      {/* The terminal's review-screen Cancel exists only for a question set,
          and is reached by replaying every answer, hence gated on complete. */}
      {questions.length > 1 && current === questions.length - 1 ? (
        <Button type="button" size="sm" variant="ghost" disabled={!complete || pending} onClick={() => void submit(true)}>
          Cancel the set
        </Button>
      ) : null}
      <span className="text-xs text-muted-foreground">{complete ? "The agent resumes as soon as you send." : questions.length > 1 ? "Answer every question, then submit." : "Choose an option, then send."}</span>
      <span className="ml-auto">{dismissLink}</span>
    </>
  )

  return shell(body, footer)
}


/// Questions a person dismissed: still owed an answer, so they flash (the same
/// red beacon as structured questions) and can be reopened, newest first.
export function DismissedPromptsBar({
  prompts,
  onReopen,
  canReopen,
}: {
  prompts: TaskflowWorkspace["agentPrompts"]
  onReopen: (promptId: number) => Promise<void>
  canReopen: boolean
}) {
  const [busy, setBusy] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const shown = open ? prompts : prompts.slice(0, 1)
  const reopen = async (id: number) => {
    setBusy(id)
    setError(null)
    try {
      await onReopen(id)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't reopen it.")
    } finally {
      setBusy(null)
    }
  }
  return (
    <section aria-label="Dismissed questions" className="mb-3 rounded-xl border border-red-300/70 bg-red-50/40 px-3 py-2 dark:border-red-500/30 dark:bg-red-950/20">
      <div className="flex items-center gap-2">
        <QuestionBeacon />
        <p className="min-w-0 flex-1 text-sm font-medium">
          {prompts.length === 1 ? "You dismissed a question without answering it" : `You dismissed ${prompts.length} questions without answering them`}
        </p>
        {prompts.length > 1 ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => setOpen((o) => !o)}>
            {open ? "Show less" : "Show all"}
          </Button>
        ) : null}
      </div>
      <ul className="mt-1.5 space-y-1">
        {shown.map((p) => (
          <li key={p.id} className="flex items-center gap-2 text-sm">
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={p.question}>
              “{p.question}”
            </span>
            {canReopen ? (
              <Button type="button" size="sm" variant="outline" disabled={busy != null} onClick={() => void reopen(p.id)}>
                {busy === p.id ? "Reopening…" : "Reopen"}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {error ? <p className="mt-1 text-xs text-destructive">{error}</p> : null}
    </section>
  )
}
