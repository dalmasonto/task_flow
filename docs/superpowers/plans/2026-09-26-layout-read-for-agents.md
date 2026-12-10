# Layout read for agents — let an agent see how pages are arranged

**Written 2026-09-26.** Second item in the agreed order (prompts → **layout read** → screenshots →
component retirement, layout write, assets, route creation). From a gap analysis written by an agent
from its own side of the wall:

> *"Asked whether I can see or change page groups. The concept exists in the product; none of my 10
> design tools reach it. `design_list_components` returns routes as a flat `{file, path, title}` array
> — no `group`, `order` or `parent` — and in the manifest's own sequence. So I can't see the
> arrangement or infer it."*

**This is independently confirmed, not taken on trust.** An earlier reconnaissance of mine established
the same thing from the other direction: the whole group/layout subsystem has **no agent endpoint and
no MCP tool**. `GET|PUT /api/design/{project}/layout` exists but is **operator-authed**
(`RequireAuth` + `ensure_member`, `urls.rs:49-52`), while the agent surface is a closed list of seven
routes (`urls.rs:62-90`) — context, page, component, tokens, screenshot, comments, comment resolve.
So an agent cannot read the arrangement, and no amount of inference from the manifest recovers it.

## Scope: READ ONLY. The write is deliberately not in this plan.

The gap analysis recommends exactly this split, and I agree with its reasoning: *"Arranging someone's
board is a curatorial act — I'd want that write behind an explicit yes rather than as a default
capability."* Read-only is uncontroversial and removes the actual complaint — *"I can't even see how
you've grouped things"*.

**And the write has a dependency the gap analysis does not mention:** it asks the write tool to take
`base_version`, but `put_layout` is **last-write-wins with no optimistic-concurrency contract today**
(verified earlier: writes carry no `base_version` and the handler does not 409). So the write needs a
backend contract change before a tool can expose it honestly. That belongs with Part B's group work,
not here.

## Global Constraints

- `cargo test --workspace --no-fail-fast` in `backend/` (a bare `cargo test` silently omits every
  plugin crate). MCP: use its own scripts (`mcp/package.json`).
- **Stage explicit paths when committing. Never `git add -A`.** Do not commit `v2_fe/yarn.lock` or a
  plan doc. **Do not touch `mcp/dist/`** — it is git-ignored and rebuilt.
- **A concurrent workstream shares this tree.** Commit only your own paths.
- **No build, no push** — the controller owns the deploy.
- **`mcp/src` edits do not reach an agent until a rebuild AND a reinstall** of the global install. That
  is a delivery step the controller owns; the implementer must not attempt it.

## Rulings taken before execution

1. **A dedicated `design_read_layout` tool, not an extension of `design_list_components`.** The
   existing tool describes the component *registry*; the layout is a different document with a
   different shape and a different failure mode. Overloading one tool's response would make both
   harder to read, and the gap analysis reached the same conclusion independently.
2. **Reads are FORGIVING, writes are STRICT** — the asymmetry this plan inherits from `layout_doc.rs`
   and which the product already applies to every document it touches. A stored document outlives the
   pages it names, so the read must filter to known routes (`filter_to_known`) rather than refuse a
   document it cannot fully reconcile. **An agent asking what the arrangement is must get an answer
   even when the document names a page that has since been deleted.**
3. **The response carries the arrangement as the panel shows it, not the raw document.** Include the
   groups with their names and their ordered routes, the flow order, and the page labels — because
   the point is that an agent can *see how things are grouped*, and a shape that requires
   re-deriving the grouping from ids defeats it.
4. **No new capability beyond reading.** No writes, no group mutations, no label changes. If the
   implementer finds the read cannot be built without a write, that is a signal to report rather than
   to widen the scope.

## Task 1: `design_read_layout`

**Files:** an agent-authed route in `backend/plugins/taskflow-design/src/{urls,agent_views}.rs`,
`mcp/src/server.ts` (the tool), plus tests.

1. **Backend: an agent-authed layout read.** Follow the existing agent-surface pattern — `agent_views.rs`
   already resolves and authorises the agent's project (see `context()`), and `urls.rs`'s agent block
   is where the route belongs. **Reuse `views::get_layout`'s document loading rather than writing a
   second loader**, and apply the read-side filtering the operator route applies.
2. **MCP: `design_read_layout`** — a read tool in the design block of `mcp/src/server.ts`, described so
   an agent knows it exists and what it answers. Its description should say plainly that this is how
   an agent learns the arrangement, because the gap being closed is an agent not knowing it *could*
   ask.

**Tests.** The route is **agent-authed and project-scoped** — an agent must not read another project's
layout (mutate the project check and show the test dies). A document naming a deleted route is
**served, filtered**, not refused (ruling 2) — and that test must fail if the filtering is removed in
the direction of refusing. The response carries groups, their order, and their routes (ruling 3).
