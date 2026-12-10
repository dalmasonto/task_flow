# Cancel a prompt — the missing human half of the prompt gate

**Written 2026-09-26**, after a live production report from the user:

> *"the issue is, there is no way to cancel a prompt that reached the UI but was resolved
> in the terminal. This holds all messages blocking them! So I had to answer the prompt and ask
> the agent to skip it."*

## What actually happens

`mcp/src/prompt-gate.ts` pauses pane message delivery while **this** agent has an open prompt —
deliberately, because injecting text into a pane that is waiting on a prompt corrupts the answer.
Its opening comment: *"#127: pause pane message delivery while THIS agent has an open prompt."*
The gate's authority is `GET /api/taskflow/agents/prompts` (`list_open_prompts_as_agent`), which
returns this agent's `pending` prompts.

**The gate has exactly one way to open again: something must stop the prompt being `pending`.**
Three paths exist today, and every one of them is driven by the agent:

| Path | Who calls it | What it does |
|---|---|---|
| `report_session_prompt` (`views.rs:4491`) | agent-authed | reporting a **new** prompt cancels the previous pending ones (supersede) |
| `clear_session_prompt` (`views.rs:4528`) | **agent-authed** | the agent's pane-watcher sees the prompt leave the screen and clears it |
| `answer_prompt` | human-authed | answers it — which is the user's workaround |

So if a prompt is answered **in the terminal** and the MCP misses the transition — the session was
restarted, the watcher raced, the agent answered locally before the MCP looked — the row stays
`pending` **for ever**, the gate never opens, and **every message for that agent queues behind it
silently**. The user's only escape today is to answer a prompt they have already answered, then tell
the agent to skip the answer.

**The state it needs already exists, and says so.** `TaskflowPromptStatus` (`models.rs:445`) is
`Pending | Answered | Cancelled`, and `Cancelled`'s own doc comment reads: *"The prompt left the
agent's screen before anyone answered it — the agent was answered locally, timed out, or
cancelled."* `cancel_pending_prompts` (`views.rs:4744`) exists and already emits the `:prompts`
event, which `mcp/src/events.ts:114` routes to the gate — so a cancel **un-gates a live session
immediately**, with no reconnect.

**The gap is one missing caller: a human-authed path.**

## Global Constraints

- `cargo test --workspace --no-fail-fast` in `backend/` (a bare `cargo test` silently omits every
  plugin crate). Frontend: `npx tsc -b && npm test`. **Never `npm run build`** — the build publishes.
- **Stage explicit paths when committing. Never `git add -A`.** Do not commit `v2_fe/yarn.lock` or a
  plan doc.
- **Do not edit an applied migration.** This plan needs no schema change at all — `Cancelled` already
  exists in the column's choices.
- **A concurrent workstream shares this tree.** Commit only your own paths.
- **No build, no push** — the controller owns the deploy.

## Rulings taken before execution

1. **Cancel is per-prompt and human-authed, mirroring `answer_prompt`'s authorisation.** Not
   session-wide: the user is dismissing *a card*, and the session may legitimately have other
   prompts. Authorisation must match `answer_prompt`'s (the prompt's project, and the caller's
   membership) — a cancel that any authenticated user could fire would let one member unblock
   another's agent.
2. **Cancelling must emit the same `:prompts` event the other paths do**, so a running MCP
   re-evaluates its gate without waiting for a reconnect. A cancel that only writes the row leaves
   the agent blocked until its next reconnect — which is the bug, not the fix.
3. **Only a `pending` prompt can be cancelled; already-terminal prompts are a no-op, not an error.**
   The card can be stale by the time it is clicked (the agent answered it first), and a 500 there
   would be worse than a quiet success.
4. **No staleness timeout, and no change to the gate.** A "cancel after N minutes" would un-gate an
   agent that is genuinely still waiting on a real prompt — which is the corruption #127 exists to
   prevent. Cancellation is the designed answer; the user's ability to fire it is what was missing.
5. **`answer_prompt`'s existing supersede behaviour stays.** Reporting a new prompt cancelling the
   previous pending ones is correct and unrelated.

## Task 1: A human can cancel a prompt

**Files:** `backend/plugins/taskflow-agents/src/{urls,views}.rs`, the frontend prompt card
(`v2_fe/src/components/chat/prompt-card.tsx` and whatever feeds it), plus tests.

1. **Backend: `POST /api/taskflow/prompts/{prompt}/cancel`.** Human-authed, gated exactly as
   `answer_prompt` is. Sets the prompt to `Cancelled` **iff it is `Pending`** (ruling 3), and emits
   the `:prompts` event (ruling 2). Reuse the existing plumbing rather than writing a parallel path —
   `cancel_pending_prompts` already knows how to move prompts and emit; a per-prompt sibling is the
   natural shape, but if reuse turns out to be awkward, say so in the report rather than duplicating
   the emit.
2. **Frontend: a cancel affordance on the prompt card.** A person looking at a card for a prompt
   their terminal already resolved must be able to dismiss it, and the card must say what dismissing
   does — it unblocks the agent. Follow the card's existing component and action conventions.

**Tests.** The cancel flips a `pending` prompt to `Cancelled`; a non-member is refused; an
already-`Answered` prompt is a no-op rather than an error; **the prompt drops out of
`list_open_prompts_as_agent`** — that is the assertion that proves the gate can open, since that
endpoint is the gate's only authority; and the `:prompts` event is emitted (a test that the other
paths' emit is exercised by, or an assertion on the event, whichever this codebase supports).

**The test that matters most** is the `list_open_prompts_as_agent` one, mutated: if it passes with
the cancel removed, it is not testing the fix.
