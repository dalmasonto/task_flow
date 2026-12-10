# Design page: server thumbnails + phone tuning

Dalmas, 2026-12-06. The design page must open a project with ~150 screens on a
phone without hanging, the way Google Stitch shows its designs.

## Why it hangs today

- Every board that is not live shows a snapshot, and the snapshot is made IN THE
  BROWSER: a hidden iframe loads the full page and the page draws itself
  (`design-snapshots.ts` → the export's `capturePage`). A cold visit to 150
  screens is 150 full page loads plus rasterising, one after another, on the
  phone. Boards sit on placeholders for minutes; the main thread stays busy.
- Up to 24 live iframes on every device (`LIVE_FRAME_BUDGET`), phone included.
- All 150 board nodes stay in the DOM (React Flow without
  `onlyRenderVisibleElements`).

## Goals / non-goals

- Goal: a phone opens 150 screens and sees pictures of them quickly, and can pan
  and zoom without hanging. Desktop gets faster too.
- Goal: pictures are never stale (same rule as today: keyed by a version stamp).
- Non-goal: changing what a live board is (still the real page in an iframe,
  same sandbox and security).
- Anti-goal: the server falling over because 150 renders were asked for at once.

## Approaches (Dalmas picked 1)

1. **Server thumbnails + tuning.** The server renders each screen once per
   version with the existing headless-Chrome renderer, stores a small WebP, and
   the canvas shows images. The phone does no snapshot work. Cost: server
   renders (150 the first time, then only changed pages) and storage.
2. Client-side tuning only: cheaper, but a first visit still makes the phone
   build every snapshot.
3. Measure first: rejected in favour of building, the cause is clear above.

## Design

### Backend (taskflow-design)

- **Model `DesignThumbnail`**: project, route, device, theme, stamp, storage
  key, created_at; unique `(project, route, device, theme)`. Migration via
  `makemigrations`.
- **Stamp computed on the server**, from the same inputs as the frontend's
  `routeVisualStamps` (route file version, tokens version, resources version,
  versions of the components the route uses). The client never supplies it.
- **`POST /api/design/{project}/thumbnails`** (project member), body
  `{ items: [{ route, device, theme }] }` (cap 200). Answers
  `{ ready: { "<route>|<device>|<theme>": url }, pending: [...], unavailable: bool }`.
  Each item whose stored stamp matches → `ready` with a `/media/<key>` url (the
  key changes with every render, so the browser may cache it forever). The rest
  → queued for render and listed in `pending`. `unavailable: true` when the
  renderer isn't configured, so the client falls back to its own capture.
- **Render queue**: in-process, de-duplicated by (project, route, device,
  theme, stamp), at most 2 renders at a time server-wide, each with the
  existing timeout. Render at the device's CSS viewport, dpr 1, downscaled to at
  most 480 px wide, re-encoded as WebP (the `image` crate, as for avatars).
  On success: store, upsert the row, delete the old file, and emit a realtime
  event `design_thumbnail` `{project, route, device, theme, url}`.
- **Media access**: a thumbnail key is readable by members of its project.
- **Pre-warming**: none in v1. Renders happen when someone opens the page;
  after an edit only the changed routes re-render, because only their stamps
  move.

### Frontend (design canvas)

- `useBoardSnapshot` asks the server first (one batched request for the boards
  in the snapshot window, not one per board) and uses the returned URL as the
  board's image (`<img loading="lazy" decoding="async">`). Pending boards keep
  their placeholder and swap in when the realtime event or a slow re-poll
  (every 5 s while anything is pending) brings their URL. Only when the server
  says `unavailable` does the old in-browser capture run.
- **Phone budgets**: on a coarse pointer or a narrow viewport, the live budget
  is 4 instead of 24 and the "nothing is live below this zoom" threshold rises,
  so a zoomed-out phone canvas is pure images.
- **Only on-screen boards in the DOM**: turn on React Flow's
  `onlyRenderVisibleElements`, after checking flows/edges and the live window
  still behave.

## Builder's calls (mine, open to correction)

- 480 px wide WebP, quality ~80 (lossy, unlike avatars): a board thumbnail is
  shown small; full detail comes from the live iframe when zoomed in.
- 2 concurrent renders: matches the shared-Chromium sidecar (#656) and keeps the
  VPS responsive; a cold 150-screen project fills in over a few minutes on the
  server, with the screens nearest your view first.
- The server keeps one thumbnail per (route, device, theme), never a history.

## Verification

- Backend tests: stamp matches the frontend formula; ready/pending/unavailable;
  queue de-duplicates; access is project-scoped; a write moves the stamp.
- Headless check on a phone viewport with CPU throttling and ~150 screens:
  first paint of the canvas, main-thread long tasks, time until every visible
  board has an image; before vs after.
