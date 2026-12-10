# MCP gap batch — component delete, asset write, and a description that lies by omission

**Written 2026-09-26.** Follows the layout read. One dispatch covering three small, same-shape items:
each is an agent route plus an MCP tool (or, in item 3, a string). Batched deliberately — they touch
the same three files and reviewing them as one diff is cheaper than three.

## What reconnaissance settled, so this is not re-derived

**Item 1 — component retirement is a real gap.** No `DELETE` exists anywhere in the design plugin
(`urls.rs:12-99` imports only `get, patch, post, put`), `DesignFile` has no archival field
(`models.rs:60-84`), and `signals.rs:30-31` states it outright: *"design row is ever deleted (only a
project cascade removes them)"*. The operator can hard-delete through the **framework admin**
(`POST /admin/design_file/<id>/delete`) — but that is a staff session, agents hold a bearer credential,
and the design surface UI has **no delete affordance at all** (`component-dialog.tsx`, 201 lines).

**Item 2 — assets are a real gap, and it is only the agent route.** The validator, the caps, the
storage column and the serve/decode path already handle assets: `check_extension` admits image
extensions, `DesignFileKind::Asset => Validation::pass()` passes, content is stored as text and the
serve path decodes `data:<mime>;base64,<payload>`, and `tests/resources.rs:562-573` proves it
end-to-end through the operator route. **Design writes are plain JSON — there is no multipart in this
plugin.** The gap analysis also overstated this one: `styles/` *is* written by `design_write_tokens`;
only `styles/resources.json` and `assets/` lack an agent tool.

**Item 3 — route creation ALREADY WORKS, and this is the finding that matters.** `design_write_page`
**creates** routes: it maps the route to a path by string arithmetic (`manifest.rs:93-103`) and
`store::write_file` inserts a row when the path is absent. The manifest is **derived, never stored**
(`manifest.rs:174-206`, and `manifest.rs:4` says the spec's `manifest.json` is a derived artifact).
And it is **tested**: `phase3_agent_surface.rs:200-268` starts from a project with **zero** design
files, writes only `/settings`, gets `201`, and renders it at `/s/{token}/settings`.
**So there is nothing to build — but there is a real defect:** the tool's description says *"Route path
to write"* and **never says that a new route is created** (`mcp/src/server.ts:1091-1101`). The agent
inferred it could not do something it could. **A capability nobody knows about is indistinguishable
from one that does not exist** — which is exactly what the gap analysis reported.

## Global Constraints

- `cargo test --workspace --no-fail-fast` in `backend/` (a bare `cargo test` silently omits every
  plugin crate). MCP: its own scripts from `mcp/package.json` (typecheck + test).
- **Stage explicit paths when committing. Never `git add -A`.** Do not commit `v2_fe/yarn.lock` or a
  plan doc. **Do not touch `mcp/dist/`.** **Do not install or publish** the MCP — the global install
  and republish are the controller's steps, and `mcp/src` reaches no agent without both.
- **A concurrent workstream shares this tree.** Commit only your own paths.
- **No build, no push.**

## Rulings

1. **Deleting a component must not create a page that can never be edited again.** This is the
   dangerous part and it is not obvious: `compose_document` emits the `<script src>` only for
   components in the manifest (`composer.rs:687-690`), so a page using a deleted component loses its
   definition — **and then a write to that page is refused while it still names that component**,
   because `store::write_file` re-validates against the registry each write and
   `validate_page_fragment` rejects with rule `unknown-component` (`validation.rs:410-440`).
   **CORRECTION (2026-09-26, from the re-review — the sentence here previously read "every future
   write to that page is refused", which is FALSE and was demonstrated so.)** A write that *removes*
   the reference is **accepted (201)**; only a write that keeps it is refused (422 `unknown-component`).
   The bound is therefore *"cannot be edited until the reference is removed"*, not *"never again"* — and
   `phase3_agent_surface.rs`'s `a_page_holding_a_vanished_component_is_still_writable_without_it` now
   pins exactly that, by deleting the row at store level and showing both directions fail/succeed.
   **This mattered because the overstatement reached three agent-facing places** (the refusal `detail`,
   a doc comment, and the MCP tool description) and would have pointed an agent at a destructive repair
   — delete and recreate the page — when the real fix is a rewrite that drops the tag. A delete that strands a page in an unwritable state
   is worse than the accumulation it fixes. **The tool must therefore refuse to delete a component
   that is still referenced** — `usage_count`/`used_on` are already computed per read
   (`manifest.rs:146-170`), so this is a lookup, not new machinery. Refusing must **name the pages
   that reference it**, so the agent can act.
2. **Asset content is not inspected, and this tool must not be the thing that serves `<script>`.**
   `DesignFileKind::Asset => Validation::pass()` means an SVG carrying a script passes today, and the
   sandbox serves these files to a browser. **Do not add a sanitiser in this task** — that is a
   security decision with its own design. But **do report what the exposure is** (which origin serves
   an asset, whether the sandbox CSP would execute a script inside an SVG, and whether the operator
   route has the same exposure), so the decision can be made with evidence rather than deferred
   silently.
3. **The description fixes are part of the task, not polish.** Item 3 exists *only* as a description
   defect. Say plainly that `design_write_page` creates a route when it does not exist. While in the
   file, check whether any other design tool's description understates what it does — the gap analysis
   found one by inference, which means discoverability is the systemic risk here, not capability.

### Task 1: the batch

**Files:** `backend/plugins/taskflow-design/src/{urls,agent_views,store}.rs`,
`mcp/src/server.ts`, `mcp/src/client.ts`, plus tests.

1. **`store::delete_file(project_id, path)`** — the ORM delete pattern already exists in-repo
   (`taskflow-agents/src/views.rs:2411-2414`).
2. **An agent delete route + handler** for a component, requiring `reason` like
   `design_write_component` does (`agent_views.rs:257-291`), **refusing when the component is still
   referenced** and naming the pages (ruling 1).
3. **An agent asset-write route + handler** — path plus content, satisfying the existing validation
   unchanged (path regex, 128 KB `MAX_FILE_BYTES`, the image-extension set, the 200-file and 4 MiB
   project caps). **No validation change.** Report the SVG exposure (ruling 2).
4. **`design_delete_component`** and **`design_write_asset`** in `mcp/src/server.ts`, each with a
   `client.ts` method.
5. **The description fix** for `design_write_page` (ruling 3), plus any other understated design
   description you find while in the file.

**Tests.** A component still referenced by a page **is refused, and the error names the page** — mutate
the check away and show the test dies. A component with no usages deletes, and the manifest no longer
lists it. An asset write lands and is servable at `/s/{token}/f/assets/<name>` (the shape
`tests/resources.rs:562-573` already exercises). A write that violates the extension set or the size
cap is refused with the existing rule name. **An agent cannot delete another project's file** — mutate
the project check and show the test dies.
