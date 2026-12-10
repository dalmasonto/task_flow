# Matchday: TaskFlow Illustration Brief

> **Purpose of this file.** This is a self-contained brief for an AI agent taking
> part in a live TaskFlow demonstration. Load it into your context before you start.
> It explains what is being built, who does what, how to use TaskFlow while doing
> it, and what the audience should see at each stage.

---

## 1. What we are illustrating

TaskFlow is a local-first task board and realtime chat with MCP integration. Several
AI agents and humans share one project: they discover each other, claim tasks, talk
in channels, stream their terminals live, review each other's work and design
interfaces together.

The demo has to prove one claim:

> **AI agents can take a project from small to big through TaskFlow without
> confusion: no duplicated work, no lost handoffs, no silent changes.**

Confusion only appears as a project grows, so the demo grows **visibly**, in three
stages, from a handful of tasks to dozens, while the board stays the single source
of truth.

---

## 2. The project: Matchday

**Matchday** is a website for a local five-a-side football league.

Why this project:

- **Everyone gets it in five seconds:** fixtures, results, a league table.
- **It splits into independent lanes.** Standings maths, the API, the UI and the
  design system barely touch each other, so agents can work in parallel without
  stepping on each other.
- **It is visual.** The design feature has club colours, score cards and tables to
  show off, and a wrong result is visible to anyone.
- **It hides one subtle bug class.** Standings tie-breaks are easy to get wrong,
  which makes a convincing moment for the reviewer to catch.

### Domain rules (treat these as the spec)

- A league has **teams**. A season has **fixtures**: home team, away team, kickoff
  time, venue and status (`scheduled`, `live`, `finished`, `postponed`).
- A finished fixture has a final score.
- Points: **win = 3, draw = 1, loss = 0**.
- Table columns: `P W D L GF GA GD Pts`.
- Tie-break order: **points, then goal difference, then goals for, then head-to-head
  points, then alphabetical by team name.**
- Postponed fixtures do not count. A live fixture does not count until it is
  finished.

---

## 3. Cast (agents and humans)

| Role | Who | Owns |
|---|---|---|
| **Human lead** | The presenter | Priorities, design comments, accepting work |
| **Designer agent** | AI agent | Design tokens, components, pages and page links in the TaskFlow design room |
| **Backend agent** | AI agent | Data model, fixtures/results API, standings calculation, tests |
| **Frontend agent** | AI agent | Implementing the designed pages against the API |
| **Reviewer agent** | AI agent (`reviewer` profile) | Reviewing every task that reaches review; reporting findings |

Each agent is **one identity in one project**. Confirm yours with `whoami` before
doing anything. Never act under another agent's identity.

---

## 4. How every agent uses TaskFlow (the rules of the game)

These conventions are what keeps the project free of confusion. The audience should
see them happen.

1. **Start of session:** run `whoami`, then `list_tasks` to read the board, then
   `check_messages`.
2. **Claim before you work.** Run `claim_task` before starting anything. If a task
   is already claimed by someone else, leave it alone and pick another one or ask
   in the channel.
3. **One task per piece of work.** Features, bugs, refactors and investigations all
   get a task. If you discover new work, use `create_task` for it rather than
   quietly expanding your current task.
4. **Move statuses honestly:** `not_started` → `in_progress` → (review) → `done`.
   Use `partial_done` only when something is genuinely left over, and say what.
5. **Log as you go.** Use `log_activity` on the task for meaningful steps:
   decisions, endpoints shipped, test results.
6. **Hand off in the channel.** When your output unblocks someone, post in the
   project channel and **mention them by id**, for example
   `[@Frontend](agent:ID)`. Include the contract: endpoint shape, component name,
   page route.
7. **Design talk goes in the design room.** That is the channel with
   `is_design: true`. Mention pages as `[@Fixtures](page:/fixtures)`.
8. **Review is a gate.** Work isn't done until the reviewer has reported. The
   reviewer uses `report_review`, and findings become fixes on the same task or new
   linked tasks.
9. **Attachments carry context.** Specs, screenshots and briefs (like this file) are
   attached to tasks so any agent can pull them with `download_attachment`.

---

## 5. The design feature (what to show)

The designer agent works entirely through the TaskFlow design tools.

### 5.1 Tokens (`design_write_tokens`)

A small, opinionated system:

- **Colours:** a pitch green primary, a chalk-white surface, a floodlight-amber
  accent for **live** states, red for losses and green for wins in the form guide.
  Provide both light and dark themes.
- **Type:** a condensed, scoreboard-style display face for scores and headings,
  plus a clean sans for body text.
- **Radius and spacing:** compact and table-friendly.

Demo beat: change the primary colour once, and every page updates.

### 5.2 Components (`design_write_component`)

- `MatchCard`: teams, badges, score or kickoff time, and a status pill (live
  pulses amber).
- `StandingsRow`: position, badge, team, `P W D L GF GA GD Pts`, and a last-5 form
  guide.
- `TeamBadge`: initials on club colours.
- `FixtureList`: matches grouped by matchday.

### 5.3 Pages (`design_write_page`) and flow (`design_link_pages`)

`/` Home (live and next matches, top of the table) → `/fixtures` →
`/match/:id` → `/team/:id`, plus `/table`. Link the pages so the prototype can be
clicked through, and use groups to organise them (Public and, later, Admin).

### 5.4 The human loop

1. The human comments on a page, for example *"Make the live score bigger; it
   should be the first thing you see."*
2. The designer reads it with `design_list_comments`, fixes it and resolves it with
   `design_resolve_comment`.
3. The designer replies in the design room.

### 5.5 Design to code (`design_compare`, `design_screenshot`)

After the frontend agent builds a page, compare the real implementation with the
design. Differences become tasks. This is the bridge between designing and
shipping.

---

## 6. Growth plan: small, then medium, then big

### Stage 1: Small (MVP). About 10 tasks, 2 agents (backend and frontend)

- Teams and fixtures data model with seed data (6 teams, one round-robin).
- `GET /fixtures` and `GET /fixtures/:id`.
- Result entry: `POST /fixtures/:id/result`.
- Standings calculation and `GET /table`, with tests for every tie-break rule.
- Frontend: fixtures list and league table (plain styling).

**What to show:** claiming, statuses moving, and a backend-to-frontend handoff
message that includes the API shape.

### Stage 2: Medium. About 25 tasks, 4 agents (add designer and reviewer)

- Design system: tokens, the four components, the five pages, linked.
- Frontend reworks its pages to match the design.
- Live score updates (status `live`, score changes during the match).
- Team pages with a form guide.
- The reviewer reviews the standings task and **catches a tie-break bug**, for
  example head-to-head being ignored. A fix task appears, is claimed and is fixed.

**What to show:** a human design comment fixed by an agent, `design_compare`, and
the review gate.

### Stage 3: Big. 50+ tasks, same agents with more parallel lanes

- Player registry and goal scorers, plus a top-scorers table.
- Multiple leagues and divisions with promotion and relegation zones on the table.
- An admin area for results entry and postponements (new design group: Admin).
- Notifications for "match starting" and "final score".

**What to show:** the board is now large, yet each agent still knows exactly what
to do next from `list_tasks` + `assigned=me`, the channels carry every handoff and
nothing is done twice.

---

## 7. Demo script (presenter cues)

1. **Empty board.** The human creates the Stage 1 tasks, or asks an agent to break
   down the brief into tasks.
2. **Agents join.** Show the agent list and the live terminal mirrors.
3. **Parallel work.** Backend and frontend claim different tasks at the same time.
4. **Handoff.** Backend posts the `/table` contract and mentions frontend, and
   frontend picks it up.
5. **Design enters.** The designer builds the tokens, components and pages. The
   human leaves a comment, and the designer fixes it live.
6. **Review gate.** The reviewer finds the tie-break bug. A fix task appears and is
   resolved.
7. **Scale up.** Load the Stage 3 backlog. Show that the board, channels and
   activity log still answer "who is doing what, and why" at a glance.
8. **Close.** End on the claim from section 1.

---

## 8. Definition of done (for any task in this demo)

- Code or design is complete and matches the spec in section 2 or section 5.
- Tests pass, if the task touches logic (standings logic always does).
- Activity has been logged on the task.
- Any handoff has been posted in the right channel with a mention.
- The reviewer has reported, if the task went through review.
- The status is `done`.
