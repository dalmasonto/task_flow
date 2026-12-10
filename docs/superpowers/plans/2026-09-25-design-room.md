# Give design its own room — marked by property, created with the project

**Written 2026-09-25, revised the same day before implementation landed.** The user's decision:

> *"I prefer we have two properties on channels for the same. This will remove the ambiguous order and
> get by index, have `is_design`, `is_public`, on the model. For now there can be only one per project
> both created when the project is created in a single tx atleast. if not created, a backfill should be
> able to do that. So fix them the proper way to avoid the ultimate incoming sort keys."*

> *"And infact if users decide to create other rooms in the same project, there won't be any harm
> infact!"*

Today design messages live **in the project room** and are separated from ordinary chat only by a
per-message boolean, `is_design` (`backend/plugins/taskflow-agents/src/models.rs:283`, whose doc
comment says *"the design page filters the Project-room channel to `is_design = true`"*). That makes
"which conversation am I in" a property of **what the sender declares** rather than **where it is
posted**, so an agent that forgets the flag silently drops a design message into general chat.

**The revision.** An earlier draft of this plan added a `kind` variant (`Design`) and selected rooms by
kind, with a lazy adopt-on-create. **That is superseded**, for a reason the user's second message
makes decisive: if users may create additional rooms in a project — which they may, harmlessly — then
**any lookup by `kind`, by `title`, or by index is ambiguous by construction**, because a user's room
can match a looser predicate. Two boolean markers remove the ambiguity at the source: *the* public room
and *the* design room are identified by what they **are**, not by where they sort.

## Global Constraints

- **Migrations: never edit or regenerate an existing `NNNN_*.json`.** Migrations are tracked **by
  name**, so a same-id rewrite is silently skipped and the DB keeps a stale schema — invisible to
  tests, because test DBs are always fresh. A schema change is **a new file with a new name**.
  Precedent for adding a bool column: `backend/migrations/taskflow_agents/0020_add_taskflow_agent_message_is_design.json`.
- **`cargo test --workspace`** in `backend/` — a bare `cargo test` silently omits every plugin crate.
  Frontend: `npx tsc -b && npm test`. **Never `npm run build`** — the build is the publish.
- **Stage explicit paths when committing. Never `git add -A`.** Do not commit `v2_fe/yarn.lock` or the
  plan doc.
- **`is_design` on a *message* keeps working.** The column stays and is kept populated; this plan only
  changes where its value *comes from*. Precedent for keeping a superseded field: `target_agent`
  (`models.rs:256-260`), annotated *"for back-compat with rows/readers that predate this field"*.
- **Realtime routing is per-project, not per-channel** (`backend/src/realtime.rs:307`) — no routing
  change needed. Verified.
- **Visibility is implicit for non-`Direct`/`Group` kinds** (`backend/src/rest.rs:205-218`,
  `views.rs:3329-3342`), so both new rooms are project-wide visible with no roster rule added. Roster
  rows for agents are still written, mirroring `ensure_project_room` (`views.rs:2821-2841`).

## The architectural constraint that shapes the creation path

**`taskflow-projects` cannot create the channels.** `taskflow-agents` depends on
`taskflow-projects` (`plugins/taskflow-agents/Cargo.toml`), so `create_project`
(`taskflow-projects/src/views.rs:438-560`) calling into the channel code would be a **dependency
cycle**. The user asked for creation *in the same transaction as the project*; the only mechanism that
can do that without inverting the crate graph is a **signal**.

Signals are already the pattern here (`taskflow-design/src/signals.rs`, `taskflow-tasks/src/lib.rs`,
`session_timer.rs`). **And there is a recorded trap for exactly this:** the ORM fires
`bulk_post_save` (ids only) on the REST PATCH path and `post_save` on `Manager::save`, so **a
side-effect hook must subscribe to both or it misses a path.**

So the invariant is delivered in three layers, and the layers are what make it trustworthy:

1. **Signal** on `TaskflowProject` (both save paths) → `ensure_project_rooms(project_id)`.
2. **Backfill** in the plugin's `on_ready` — the repo's documented row-seeding hook
   (`backend/src/main.rs:313-318`), currently unused for real work — for every project missing either
   room. This is what the user's *"if not created, a backfill should be able to do that"* asks for.
3. **Idempotent `ensure_project_rooms`**, so a missed signal, a failed transaction or an old row is
   self-healing and the invariant is enforced rather than hoped for.

**Honest limit to state in the report:** whether the signal runs inside the project's own transaction
depends on the ORM's signal timing. A strict same-transaction guarantee is *not* assumed — idempotence
plus the backfill is what makes the outcome equivalent. Do not claim a same-tx guarantee you have not
verified.

## Rulings taken before execution (the user waived the questions)

1. **The two rooms are marked by property, not by `kind`.** Add `is_public: bool` and `is_design: bool`
   to `TaskflowAgentChannel`. Both rooms keep `kind = Project` so the existing visibility gates treat
   them as project-wide — the markers, not the kind, are what select them. **Every lookup that today
   finds a room by kind, title or index must become a property lookup.** That is the point of the
   revision.
2. **Existing design messages are re-pointed when a project's design room is created.** This rides the
   `ensure_project_rooms` path rather than a data migration. It is idempotent and project-scoped. Cost
   if wrong: history is re-pointed rather than copied, so rolling the feature back leaves old design
   messages in the design room — visible either way.
   **CORRECTION (2026-09-25, from Task 1's review — this ruling's original premise was FALSE.)** It
   claimed *"migrations are schema-only and there is no `RunSql` anywhere"*. That is wrong:
   `Operation::RunSql` exists (`vendor/umbral-core/src/migrate.rs`, rendered on both backends) and **is
   already used in this repo** — `migrations/taskflow_agents/0009_add_taskflow_message_attachment_channel.json`
   is a row backfill with a `reverse_sql`. The claim came from reconnaissance and was propagated into
   this plan, the Task 1 dispatch and a code comment; all three are corrected. **The ruling survives on
   different grounds:** adopt-on-create is still the right shape for the *runtime* case, because a
   project's design room is created at runtime and has no history to migrate — there is nothing for a
   migration to re-point. What the correction *does* change is durability elsewhere: see Task 1's
   item 3b, where `RunSql` is the route that makes the marker guard permanent rather than
   boot-installed.
3. **The design room is hidden from ordinary chat surfaces** and reachable from the design page and by
   agents via `list_channels_as_agent`. Cost if wrong: one filter, reversible in a line.
4. **Title `"Design room"`, `"Project room"` unchanged** — the names are now cosmetic, because
   selection is by property. Cost if wrong: none; the names are no longer load-bearing.
5. **`is_design` on a message becomes derived, not declared:** set from the destination channel's
   `is_design` on both send paths. The parameter stays accepted so no client breaks. Cost if wrong: an
   agent posting a design message to the project room gets it in the project room, visibly, rather
   than silently misplaced.

## Tasks

### Task 1: Backend — the two rooms exist, are marked, and are found by property
**Files:** `backend/plugins/taskflow-agents/src/models.rs`, `.../views.rs`, `.../lib.rs` (or a new
`.../signals.rs`), a **new** `backend/migrations/taskflow_agents/0021_*.json`, plus tests.

1. Add **`is_public: bool`** and **`is_design: bool`** to `TaskflowAgentChannel` (both default false)
   with a **new** migration file adding both columns.
2. **`ensure_project_rooms(project_id)`** — idempotent; creates the public room
   (`is_public = true`, title `"Project room"`) and the design room (`is_design = true`, title
   `"Design room"`) if absent, writing agent roster rows as `ensure_project_room` does; when it
   creates the design room it performs ruling 2's re-point of that project's `is_design = true`
   messages.
3. **`find_public_room`** and **`find_design_room`** — by property only, **no fallback, no ordering**.
   Retire or narrow the current `find_project_room` (`views.rs:2849-2866`), whose fallback returns
   *any* non-`Direct` channel: with a design room, or with any user-created room, that returns the
   wrong channel — and `ensure_project_room` consults it first, while `apply_review` (`views.rs:2941`)
   posts review report-backs through it.
4. **Wire the three layers:** the signal (both save paths), the `on_ready` backfill, and the call from
   `link_agent` (`views.rs:1365`).
5. Derive the message flag from the channel's `is_design` in **both** send handlers (`views.rs:435`,
   `:1494`). Update `create_channel`'s dedup branch (`views.rs:939-983`) to key on `is_public`.

**Tests:** the columns round-trip; `ensure_project_rooms` creates both, is **idempotent**, and is
safe for a project that already has user-created rooms; ruling 2's re-point touches only that
project's design messages; **`find_public_room` never returns the design room or a user room**, and
**`find_design_room` never returns the public one** — both shown to **fail** when the property
predicate is reverted; the message flag is true exactly when the destination channel is the design
room, whatever the client sent; the backfill gives rooms to a project that has none.

### Task 2: Frontend — read from the design room, and select by property
**Files:** `v2_fe/src/pages/design/DesignSurfacePage.tsx`, `v2_fe/src/lib/live-mappers.ts`,
`v2_fe/src/pages/agents.tsx`, `v2_fe/src/lib/taskflow-api.ts`, plus tests.

1. The design page selects its channel by **`is_design`**, not `title === PROJECT_ROOM_TITLE`
   (`:1023-1028`), and drops **both** filters — the server-side `{ is_design: true }`
   (`taskflow-api.ts:605`) and the in-memory `filter(m => m.isDesign)` (`:1044`). The room *is* the
   filter now.
2. One consequence to handle explicitly, not assume: the rail's read cursor passes
   `readCursorMessages={selectedChat?.messages}` (`:1059`) — today every message in the project room,
   so the watermark advances over ordinary chat. Pointed at the design room it tracks only design.
   Confirm the unread badge still behaves.
3. `mapLiveChannelChats` (`live-mappers.ts:1139-1174`) excludes the design room (ruling 3), and
   `liveChannelStatus` (`:1096-1103`) gains a case so it is not labelled `"Project room"`.
4. Replace the `chats[0]` / title fallbacks with property-based selection in **both** surfaces
   (`agents.tsx:136-137` → `is_public`; `DesignSurfacePage.tsx:1025` → `is_design`). This is a latent
   bug independent of this feature, and it is the one the user's second message makes certain.

### Task 3: Tell the agents
**Files:** `mcp/src/server.ts` (the `is_design` param description), and `AUTHORING_GUIDE` in
`backend/plugins/taskflow-design/src/agent_views.rs` if it needs a line.

The `is_design` description currently says *"Set true when this message answers a DESIGN request … It
then appears in the design conversation, not just general chat."* — describing the mechanism this plan
removes. Say instead that **the design conversation is its own room**, that both rooms are visible via
`list_channels`, and that placement follows the destination. **Delivery trap:** the MCP an agent runs
is a **global install**, so this text reaches an agent only after a rebuild **and** a reinstall, and it
must be verified by reading it back out of the running artifact.

## After the plan
A **backend** deploy is required (new columns + migration); frontend alone would be a mismatch. The
sequence is the one the phase-5 wave used, and the frontend workflow **must be disabled before the
push** because it auto-triggers on `v2_fe/**`.
