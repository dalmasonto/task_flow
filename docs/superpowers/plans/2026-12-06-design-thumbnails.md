# Design Thumbnails Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a phone opens a 150-screen design canvas without hanging: the server renders each screen once per version as a small image, and the canvas shows images instead of building snapshots in the browser.

**Architecture:** taskflow-design gains a `DesignThumbnail` table, a stamp function (the server's copy of the frontend's `routeVisualStamps`), a bounded render queue over the existing renderer (`screenshots::render_screenshot`), and a batched `POST /api/design/{project}/thumbnails`. The canvas asks that endpoint first through a batching client module, and falls back to its in-browser capture only when the server says `unavailable`. Phones get a smaller live budget, and React Flow renders only visible boards.

**Tech Stack:** Rust (umbral 0.0.13, axum, `image` 0.25 for resize + WebP), React 19 + @xyflow/react, vitest.

**Spec:** `docs/superpowers/specs/2026-12-06-design-thumbnails-design.md`

## Global Constraints

- Thumbnail: device CSS viewport, dpr 1, downscaled to at most 480 px wide, WebP. Lossless is acceptable: image 0.25 has no lossy WebP encoder. This is a deviation from the spec's "quality ~80".
- At most 2 renders at once, server-wide; each uses the existing `shot_budget_ms`.
- Batch cap: 200 items per request (400 if more).
- One row per (project, route, device, theme); a re-render replaces the file and deletes the old one.
- Migrations only via `cargo run -- makemigrations` (never hand-written).
- No realtime event in v1: the client re-polls pending items every 5 s. This replaces the spec's realtime push, which would need a new SSE bus (one EventSource app-wide rule).
- `cargo test --workspace` with `CARGO_INCREMENTAL=0`; commit with `git commit -- <paths>`; work on `v3`.

## Review Focus

- A route renamed or deleted while a render is queued: the job must not write a row for a route the manifest no longer has.
- Two users opening the same project at once: the same job is queued once, not twice.
- A stamp that moves while its render runs: the result is stored under the stamp it was rendered at, so the next request sees a mismatch and re-renders.
- Renderer unconfigured (local dev without Chromium): the endpoint answers `unavailable: true`, and the browser capture still works.
- A thumbnail URL fetched by someone outside the project: 403 from media access.

---

### Task 1: Thumbnail model, stamp, and media access

**Files:**
- Modify: `backend/plugins/taskflow-design/src/models.rs` (add `DesignThumbnail`)
- Create: `backend/plugins/taskflow-design/src/thumbnails.rs` (stamp + store helpers; `pub mod thumbnails;` in lib.rs)
- Modify: `backend/src/media_access.rs` (thumbnail rule)
- Migration: `cargo run -- makemigrations` → `migrations/taskflow_design/0009_*.json`
- Test: `backend/plugins/taskflow-design/tests/thumbnails.rs`, `backend/tests/media_access.rs`

**Interfaces:**
- Produces: `DesignThumbnail { id, project: ForeignKey<TaskflowProject>, route: String(512), device: String(64), theme: String(64), stamp: String(1024), file: String(255), created_at }`, with `unique_together [project, route, device, theme]`.
- Produces: `pub fn route_stamps(m: &DesignManifest) -> HashMap<String, String>` gives each route `"{route.version}|{tokens_version}|{resources_version}|{sorted name@version of components whose used_on has the route, comma-joined}"`. This must byte-match `routeVisualStamps` in `v2_fe/src/pages/design/design-snapshots.ts`.
- Produces: `pub async fn current(project, route, device, theme) -> Option<DesignThumbnail>`.

- [ ] Write test `route_stamps_match_the_frontend_formula`: a manifest with route `/a` v3, tokens v2, resources v0, components `b@4` and `a@1` used on `/a`. Expect `"3|2|0|a@1,b@4"`; a route with no components gives `"3|2|0|"`.
- [ ] Write test (root media_access) `a_thumbnail_is_readable_by_project_members_only`: a member reads → true; an outsider → false.
- [ ] Run both; they fail.
- [ ] Implement the model, `route_stamps`, `current`, and the media rule: the key matches `design_thumbnail.file`, then `has_project_access`.
- [ ] Run `makemigrations`, then `makemigrations` again to see "no changes detected"; `migrate` a DB copy.
- [ ] Tests pass; commit.

### Task 2: Render queue and the batch endpoint

**Files:**
- Modify: `backend/plugins/taskflow-design/src/thumbnails.rs`
- Modify: `backend/plugins/taskflow-design/src/urls.rs` (`POST /api/design/{project}/thumbnails`)
- Modify: `backend/plugins/taskflow-design/Cargo.toml` (`image = { version = "0.25", default-features = false, features = ["png", "webp"] }`)
- Test: `backend/plugins/taskflow-design/tests/thumbnails.rs`

**Interfaces:**
- Consumes: Task 1.
- Produces: `POST /api/design/{project}/thumbnails` (RequireAuth; `can_access_project`, else 404). Body `{ items: [{ route, device, theme }] }`. Answer `{ ready: { "<route>|<device>|<theme>": "<media url>" }, pending: ["<route>|<device>|<theme>"], unavailable: bool }`.
- Produces: `fn enqueue(job: Job)`, where `Job { project, route, device, theme, stamp }`; a process-wide `HashSet` of in-flight jobs and a `Semaphore(2)`.
- Produces: `pub fn to_thumbnail(png: &[u8]) -> Result<Vec<u8>, String>` decodes, fits to 480 px wide, and encodes WebP.

- [ ] Write tests:
  - `ready_when_the_stored_stamp_matches`: insert a row with the current stamp → it is in `ready`, its url ends in the file key.
  - `pending_and_queued_once_when_missing_or_stale`: a stale row → `pending`; two calls → one in-flight job. Use a test hook `thumbnails::inflight_len()`.
  - `unavailable_without_a_renderer`: env unset → `unavailable: true`, `pending` empty.
  - `outsider_gets_404`.
  - `unknown_route_is_skipped`: a route not in the manifest is in neither list.
  - `to_thumbnail_fits_480_wide`: a 1000×2000 PNG → decoded WebP is 480×960.
- [ ] Run them; they fail.
- [ ] Implement:
  - The handler builds the manifest (`store::list_files` + `manifest::build`) and computes `route_stamps`.
  - Matching rows go to `ready`. Otherwise, if the renderer is configured (`TASKFLOW_DESIGN_BASE_URL` and `configured_renderer()`), enqueue and list as `pending`.
  - The job runs `render_screenshot(route, &ScreenshotRequest{ viewport: device, theme: Theme::parse(theme), ..Default }, None, || sandbox::mint(project))`, then `to_thumbnail`.
  - Before writing, it re-reads the manifest and drops the result if the route is gone.
  - It stores the image under `thumb.webp`, upserts the row with the job's stamp, and deletes the old file.
- [ ] Tests pass; full taskflow-design suite passes; commit.

### Task 3: Canvas uses server thumbnails

**Files:**
- Create: `v2_fe/src/pages/design/server-thumbnails.ts` (+ `.test.ts`)
- Modify: `v2_fe/src/lib/design-api.ts` (`fetchThumbnails`)
- Modify: `v2_fe/src/pages/design/design-snapshots.ts` (`useBoardSnapshot` asks the server first)
- Modify: `v2_fe/src/pages/design/design-canvas.tsx` (snapshot `<img>` gets `loading="lazy" decoding="async"`)

**Interfaces:**
- Consumes: Task 2's endpoint.
- Produces: `fetchThumbnails(project: number, items: {route,device,theme}[]): Promise<{ready: Record<string,string>, pending: string[], unavailable: boolean}>`.
- Produces: `requestThumb(project, route, device, theme): void` batches calls made within 50 ms into one POST (chunks of 200). Re-polls pending keys every 5 s until ready, giving up after 3 minutes.
- Produces: `thumbUrl(project, route, device, theme): string | null`, `subscribeThumbs(fn): () => void`, `serverUnavailable(project): boolean`.

- [ ] Write tests (vitest, fake timers, stubbed fetch):
  - `batches calls within 50 ms into one request`
  - `polls pending every 5 s until ready`
  - `marks the project unavailable`
  - `drops a stale url when the stamp for that key changes`: the url map is keyed by snapshot key plus stamp.
- [ ] Run; they fail.
- [ ] Implement the module and wire it into `useBoardSnapshot`:
  - When `wanted`, call `requestThumb` and subscribe.
  - Show the server url when there is one.
  - Run the existing `requestSnapshot` path only when `serverUnavailable(project)`.
- [ ] Tests pass (`npx vitest run src/pages/design`); tsc and eslint clean on touched files; commit.

### Task 4: Phone tuning

**Files:**
- Modify: `v2_fe/src/pages/design/canvas-live.ts` (+ test)
- Modify: `v2_fe/src/pages/design/design-canvas.tsx`

**Interfaces:**
- Produces: `liveLimits(phone: boolean): { budget: number; minScale: number }`, which gives `{ budget: 4, minScale: 0.6 }` on a phone and `{ budget: LIVE_FRAME_BUDGET, minScale: MIN_LIVE_SCALE }` otherwise.
- A phone is `useIsMobile()` or `matchMedia("(pointer: coarse)")`.

- [ ] Write test `phones get 4 live boards and none below 0.6`; it fails.
- [ ] Implement and pass the limits into `liveBoardKeys`.
- [ ] Turn on `onlyRenderVisibleElements` on the `ReactFlow`. Then check by hand that:
  - flow edges still draw;
  - selection works;
  - a board scrolled back into view gets its image again.
- [ ] Tests pass; commit.

### Task 5: Verify, build, ship

- [ ] Headless check (playwright-core, phone viewport 390×844, CPU throttle 4×) on a project with ≥150 routes. Seed a throwaway project on the verify DB if none exists.
  - Record, before and after: canvas first paint, the count of long tasks over 200 ms in the first 30 s, and the time until every visible board has an image.
- [ ] `npm run build` (the build is what Dalmas sees).
- [ ] `cargo test --workspace` and `npx vitest run` both green.
- [ ] Push `v3`; tell Dalmas that prod needs `migrate` (taskflow_design 0009) and a configured renderer.
