# Per-group select in the Pages panel

**Written 2026-09-26**, from the user's request:

> *"We have deselect all page in the pages tab in the right panel but we don't have a way of only
> selecting a single group. So if we hit select group X, all its items are selected, if we deselect,
> its items are deselected. So this is good if you don't want to render all items except a few."*

The panel already has a global **Select all / Deselect** and a checkbox per row. What is missing is the
middle granularity: act on one group's pages at once, so a user can isolate a few screens instead of
opening everything.

## The mechanism, so this is not re-derived

- **The state is `openRoutes`** — note the vocabulary: pages are *open/closed*, not *selected*. Every
  row's checkbox writes it through `onToggleRoute(page.route)` (`pages-panel.tsx:347`).
- **The bulk control is already the shape to copy.** `const bulk = selectAllState(routes, openRoutes)`
  (`:290`) yields `{allOpen, next, label}`, and the control renders `checked={bulk.allOpen}` with
  `onChange={() => onOpenRoutesChange(bulk.next)}` (`:504-507`). `onOpenRoutesChange` **replaces the
  open list** rather than toggling one route, which is why it can express bulk intent at all
  (`:169-170`).
- **The file's own header already states the principle this feature must obey** (`:14-15`):
  *"**Select all / Deselect** — the same `openRoutes` state every row's checkbox writes, in bulk. **A
  second ENTRY POINT, never a second state**."*

## Global Constraints

- `npx tsc -b && npm test` in `v2_fe/`. **Never `npm run build`** — the build is the publish, and the
  controller owns the deploy.
- eslint baselines: **26 errors / 1 warning for `src`**, **27/1 repo-wide** — pre-existing. Do not fix
  them, do not add to them.
- **Commit with `git commit -F <msgfile> -- <exact paths>`.** Never `git add <paths> && git commit` —
  the index is shared. Do not commit `v2_fe/yarn.lock` or a plan doc.
- **A concurrent workstream shares this tree**, currently in `backend/` and `mcp/`. Your files are
  frontend-only, so stay in them.
- **No build, no push.**

## Rulings

1. **A second ENTRY POINT, never a second state** — the file's own rule, and the whole design of this
   feature. The group control writes **`openRoutes`** through the existing `onOpenRoutesChange`. **Do
   not add a `selectedGroups` or per-group boolean anywhere.** A second state would immediately
   disagree with the row checkboxes and the global control, and the user would have two truths about
   what is open.
2. **Mirror `selectAllState`'s shape rather than inventing one** — a per-group sibling (e.g.
   `selectGroupState(routes, openRoutes)`) returning `{allOpen, next, label}`. This matters for the
   partial case: a group with *some* pages open must behave the way the global control behaves when
   only some pages are open, decided **once in the helper**, so the two controls can never disagree
   about what "all open" means. Put the helper beside `selectAllState` so a reader meets them together.
3. **A group with no pages gets no control**, matching the existing decision for the empty case: the
   panel already says that a checked "Deselect" beside "No pages yet" is worse than nothing
   (`:496-498`). Same reasoning, same outcome.
4. **The label must say what it does, in the panel's existing vocabulary.** The global control's label
   comes from the helper; the group's should too, so "Select"/"Deselect" is consistent and the row's
   own affordance is not contradicted.

### Task 1: the group control

**Files:** `v2_fe/src/pages/design/pages-panel.tsx`, its test file, and wherever the panel's helpers
live (beside `selectAllState`), plus tests.

Place the control in each group's **header**, beside the existing order arrows — the group header is the
only thing that scopes a control to "this group's pages", and the user's mental model is "hit select
group X". It must be reachable and labelled so it is obvious which group it acts on.

**Tests.** A group whose pages are all closed opens them all; a group with all open closes them all;
**a group with some open behaves exactly as the global control does in the same situation** (assert
the two agree — that is the ruling-2 property, and the one that would silently drift). Selecting one
group leaves another group's pages untouched. An empty group renders no control.

## One trap specific to this file, worth stating before the work starts

`pages-panel.test.ts` pins **absolute tag counts** over the rendered panel — 5 `<ul>` and 7 `<li>`
(`:394`, `:397`), asserted deliberately after the nesting work. **Adding markup to a group header may
change those counts.** If it does: update the count **as a deliberate, explained change**, and say so in
the report. **Do not loosen the assertion** (e.g. to a `>=` or a `toContain`) to make it pass — that
would retire a check whose whole purpose is catching structural drift, which is the defect class this
panel's last review round was spent fixing.
