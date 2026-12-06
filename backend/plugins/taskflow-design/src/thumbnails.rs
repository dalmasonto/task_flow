//! Server thumbnails (design page performance, 2026-12-06).
//!
//! WHY. The canvas shows a picture for every board without a live iframe. Those
//! pictures used to be made in the browser (a hidden iframe loads the page and
//! the page draws itself), so a cold visit to 150 screens was 150 page loads on
//! the viewer's device: a phone hung. Here the server renders each route once
//! per version with the existing renderer and stores a small WebP; the canvas
//! just shows images.
//!
//! STALENESS. A picture is shown only while its `stamp` equals the route's
//! current stamp ([`route_stamps`]), the same formula the frontend's
//! `routeVisualStamps` uses. A write moves the stamp, so the next request
//! re-renders exactly the routes that changed.

use std::collections::HashMap;

use crate::manifest::DesignManifest;
use crate::models::{DesignThumbnail, design_thumbnail};

/// Every route's visual stamp:
/// `{route version}|{tokens version}|{resources version}|{name@version,…}` over
/// the components the route uses, sorted. Must stay byte-identical to
/// `routeVisualStamps` in `v2_fe/src/pages/design/design-snapshots.ts`.
pub fn route_stamps(m: &DesignManifest) -> HashMap<String, String> {
    let mut by_route: HashMap<&str, Vec<String>> = HashMap::new();
    for c in &m.components {
        let tag = format!("{}@{}", c.name, c.version);
        for route in &c.used_on {
            by_route.entry(route.as_str()).or_default().push(tag.clone());
        }
    }
    m.routes
        .iter()
        .map(|r| {
            let mut tags = by_route.remove(r.path.as_str()).unwrap_or_default();
            tags.sort();
            (r.path.clone(), format!("{}|{}|{}|{}", r.version, m.tokens_version, m.resources_version, tags.join(",")))
        })
        .collect()
}

/// The stored thumbnail for one (route, device, theme), whatever its stamp.
pub async fn current(project: i64, route: &str, device: &str, theme: &str) -> Option<DesignThumbnail> {
    DesignThumbnail::objects()
        .filter(
            design_thumbnail::PROJECT.eq(project)
                & design_thumbnail::ROUTE.eq(route.to_string())
                & design_thumbnail::DEVICE.eq(device.to_string())
                & design_thumbnail::THEME.eq(theme.to_string()),
        )
        .first()
        .await
        .ok()
        .flatten()
}

// ---- turning a render into a thumbnail -------------------------------------

/// The stored picture's width cap, in pixels.
pub const THUMB_WIDTH: u32 = 480;
/// At most this many renders at once, server-wide (the renderer shares one
/// Chromium and runs 4 shots at a time; this leaves one for agents'
/// screenshots). The queue, not a second pool, keeps a screen in view ahead of
/// a 150-screen warm-up.
pub const MAX_CONCURRENT: usize = 3;
/// Items per request.
pub const MAX_ITEMS: usize = 200;
const STORED_NAME: &str = "thumb.webp";

/// Decode the renderer's PNG, fit it to [`THUMB_WIDTH`] wide (never upscale),
/// and encode WebP (lossless: `image` 0.25 has no lossy WebP encoder).
pub fn to_thumbnail(png: &[u8]) -> Result<Vec<u8>, String> {
    let img = image::load_from_memory_with_format(png, image::ImageFormat::Png).map_err(|e| e.to_string())?;
    let img = if img.width() > THUMB_WIDTH {
        let height = ((img.height() as u64 * THUMB_WIDTH as u64) / img.width() as u64).max(1) as u32;
        img.resize_exact(THUMB_WIDTH, height, image::imageops::FilterType::Triangle)
    } else {
        img
    };
    let rgba = img.to_rgba8();
    let mut out = Vec::new();
    image::codecs::webp::WebPEncoder::new_lossless(&mut out)
        .encode(rgba.as_raw(), rgba.width(), rgba.height(), image::ExtendedColorType::Rgba8)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

// ---- the render queue -------------------------------------------------------

/// The order renders run in. Screens someone is looking at (`request`) go
/// first, the NEWEST request ahead of older ones, so after a pan the new view
/// jumps the queue; a screen already waiting is moved up rather than added
/// twice. Warming the rest of a project (`background`) runs only when nothing
/// is requested.
#[derive(Debug)]
pub struct RenderQueue<T> {
    front: std::collections::VecDeque<T>,
    warm: std::collections::VecDeque<T>,
}

impl<T> Default for RenderQueue<T> {
    fn default() -> Self {
        Self { front: Default::default(), warm: Default::default() }
    }
}

impl<T: PartialEq + Clone> RenderQueue<T> {
    /// Put `items` at the very front, in the order given.
    pub fn request(&mut self, items: impl IntoIterator<Item = T>) {
        let items: Vec<T> = items.into_iter().collect();
        self.front.retain(|t| !items.contains(t));
        self.warm.retain(|t| !items.contains(t));
        for item in items.into_iter().rev() {
            self.front.push_front(item);
        }
    }
    /// Add `item` to the warm-up, unless it is already waiting.
    pub fn background(&mut self, item: T) {
        if !self.contains(&item) {
            self.warm.push_back(item);
        }
    }
    pub fn contains(&self, item: &T) -> bool {
        self.front.contains(item) || self.warm.contains(item)
    }
    pub fn pop(&mut self) -> Option<T> {
        self.front.pop_front().or_else(|| self.warm.pop_front())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Job {
    project: i64,
    route: String,
    device: String,
    theme: String,
    stamp: String,
}

/// Queued or running renders (dedup), and the queue itself, under one lock.
struct State {
    inflight: std::collections::HashSet<Job>,
    queue: RenderQueue<Job>,
}

static STATE: std::sync::LazyLock<std::sync::Mutex<State>> = std::sync::LazyLock::new(|| {
    std::sync::Mutex::new(State { inflight: Default::default(), queue: RenderQueue::default() })
});
static PERMITS: std::sync::LazyLock<tokio::sync::Semaphore> =
    std::sync::LazyLock::new(|| tokio::sync::Semaphore::new(MAX_CONCURRENT));

/// How many renders are queued or running (for tests and diagnostics).
pub fn inflight_len() -> usize {
    STATE.lock().map(|s| s.inflight.len()).unwrap_or(0)
}

/// How many renders of one route are queued or running.
pub fn inflight_count(project: i64, route: &str) -> usize {
    STATE
        .lock()
        .map(|s| s.inflight.iter().filter(|j| j.project == project && j.route == route).count())
        .unwrap_or(0)
}

/// Is a renderer set up on this server?
pub fn renderer_available() -> bool {
    crate::screenshots::configured_renderer().is_some()
        && std::env::var("TASKFLOW_DESIGN_BASE_URL").is_ok_and(|u| !u.trim().is_empty())
}

/// Queue renders: `background` ones at the back of the warm-up, the others at
/// the front in the order given (moving up any that already wait). One worker
/// task per NEW job; each takes a permit and then renders whatever is at the
/// head of the queue, so the queue, not spawn order, decides what runs next.
fn enqueue(jobs: Vec<Job>, background: bool) {
    let fresh = {
        let Ok(mut state) = STATE.lock() else { return };
        let mut fresh = 0usize;
        let mut front = Vec::new();
        for job in jobs {
            let new = state.inflight.insert(job.clone());
            fresh += usize::from(new);
            if background {
                if new {
                    state.queue.background(job);
                }
            } else if new || state.queue.contains(&job) {
                front.push(job);
            }
        }
        if !front.is_empty() {
            state.queue.request(front);
        }
        fresh
    };
    for _ in 0..fresh {
        tokio::spawn(async {
            let _permit = PERMITS.acquire().await;
            let Some(job) = STATE.lock().ok().and_then(|mut s| s.queue.pop()) else { return };
            if let Err(e) = run(&job).await {
                eprintln!("design thumbnail failed: project {} route {}: {e}", job.project, job.route);
            }
            if let Ok(mut state) = STATE.lock() {
                state.inflight.remove(&job);
            }
        });
    }
}

async fn run(job: &Job) -> Result<(), String> {
    let req = crate::screenshots::ScreenshotRequest {
        viewport: job.device.clone(),
        theme: crate::screenshots::Theme::parse(&job.theme),
        ..Default::default()
    };
    let project = job.project;
    let shot = crate::screenshots::render_screenshot(&job.route, &req, None, || crate::sandbox::mint(project))
        .await
        .map_err(|e| e.to_string())?;
    let png = shot.png;
    let webp = tokio::task::spawn_blocking(move || to_thumbnail(&png)).await.map_err(|e| e.to_string())??;

    // The route may have been renamed or deleted while this ran: write nothing
    // for a route the project no longer has.
    let files = crate::store::list_files(project).await;
    let m = crate::manifest::build(project, &files, 0);
    if !m.routes.iter().any(|r| r.path == job.route) {
        return Ok(());
    }

    let storage = umbral::storage::storage_opt().ok_or("storage unavailable")?;
    let stored = storage.store(STORED_NAME, "image/webp", &webp).await.map_err(|e| e.to_string())?;
    let old = current(project, &job.route, &job.device, &job.theme).await;
    let write = match &old {
        Some(row) => {
            let mut v = serde_json::Map::new();
            v.insert("stamp".into(), serde_json::json!(job.stamp));
            v.insert("file".into(), serde_json::json!(stored.key));
            DesignThumbnail::objects().filter(design_thumbnail::ID.eq(row.id)).update_values(v).await.map(|_| ())
        }
        None => DesignThumbnail::objects()
            .create(DesignThumbnail {
                id: 0,
                project: umbral::orm::ForeignKey::new(project),
                route: job.route.clone(),
                device: job.device.clone(),
                theme: job.theme.clone(),
                stamp: job.stamp.clone(),
                file: stored.key.clone(),
                created_at: None,
            })
            .await
            .map(|_| ()),
    };
    if let Err(e) = write {
        let _ = storage.delete(&stored.key).await;
        return Err(e.to_string());
    }
    if let Some(old) = old.filter(|o| o.file != stored.key) {
        let _ = storage.delete(&old.file).await;
    }
    Ok(())
}

// ---- the endpoint -------------------------------------------------------------

#[derive(Debug, serde::Deserialize)]
pub struct ThumbItem {
    pub route: String,
    pub device: String,
    pub theme: String,
}

#[derive(Debug, serde::Deserialize)]
pub struct ThumbsInput {
    pub items: Vec<ThumbItem>,
}

/// `POST /api/design/{project}/thumbnails` `{items: [{route, device, theme}]}`
/// → `{ready: {"route|device|theme": url}, pending: [...], unavailable}`.
/// Ready = stored at the route's current stamp; pending = queued now (or
/// already). Routes the project lacks are in neither. 404 off the project.
pub async fn thumbnails(
    umbral_auth::RequireAuth(user): umbral_auth::RequireAuth<i64>,
    umbral::web::Path(project): umbral::web::Path<i64>,
    umbral::web::Json(input): umbral::web::Json<ThumbsInput>,
) -> Result<umbral::web::Response, umbral::web::StatusCode> {
    use umbral::prelude::IntoResponse;
    use umbral::web::StatusCode;
    if !taskflow_projects::scope::can_access_project(user, project).await {
        return Err(StatusCode::NOT_FOUND);
    }
    if input.items.len() > MAX_ITEMS {
        return Err(StatusCode::BAD_REQUEST);
    }
    let files = crate::store::list_files(project).await;
    let manifest = crate::manifest::build(project, &files, 0);
    let stamps = route_stamps(&manifest);
    let order: Vec<String> = manifest.routes.iter().map(|r| r.path.clone()).collect();
    let available = renderer_available();
    let stored = DesignThumbnail::objects()
        .filter(design_thumbnail::PROJECT.eq(project))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let mut ready = serde_json::Map::new();
    let mut pending = Vec::new();
    let mut asked: std::collections::HashSet<(String, String, String)> = std::collections::HashSet::new();
    let mut requested = Vec::new();
    // Only real devices and the project's own themes (one at a time): anything
    // else would queue renders, and a whole warm-up, per made-up name.
    let declared = crate::tokens::load_project_tokens_doc(project).await.declared_themes();
    let renderable = |item: &ThumbItem| {
        let theme = crate::screenshots::Theme::parse(&item.theme);
        crate::screenshots::viewport_for(&item.device).is_some()
            && !matches!(theme, crate::screenshots::Theme::All | crate::screenshots::Theme::Both)
            && crate::screenshots::check_theme(&theme, &declared).is_ok()
    };
    for item in input.items {
        let Some(stamp) = stamps.get(&item.route) else { continue };
        if !renderable(&item) {
            continue;
        }
        let key = format!("{}|{}|{}", item.route, item.device, item.theme);
        let hit = stored
            .iter()
            .find(|t| t.route == item.route && t.device == item.device && t.theme == item.theme && &t.stamp == stamp);
        if let Some(t) = hit {
            ready.insert(key, serde_json::json!(umbral::orm::FileField::from(t.file.as_str()).url()));
        } else if available {
            requested.push(Job { project, route: item.route.clone(), device: item.device.clone(), theme: item.theme.clone(), stamp: stamp.clone() });
            pending.push(key);
        }
        asked.insert((item.route, item.device, item.theme));
    }
    enqueue(requested, false);
    // Warm the rest of the project for the same devices and themes, behind
    // every requested screen, in canvas (manifest) order: on a first visit, panning to a screen nobody asked for
    // yet should still find its picture (measured: on-demand only left new
    // screens on placeholders for seconds after every pan).
    if available {
        let kinds: std::collections::HashSet<(String, String)> = asked.iter().map(|(_, d, t)| (d.clone(), t.clone())).collect();
        for (device, theme) in kinds {
            if crate::screenshots::viewport_for(&device).is_none() {
                continue;
            }
            let mut warm = Vec::new();
            for route in &order {
                let Some(stamp) = stamps.get(route) else { continue };
                if asked.contains(&(route.clone(), device.clone(), theme.clone())) {
                    continue;
                }
                let fresh = stored.iter().any(|t| &t.route == route && t.device == device && t.theme == theme && &t.stamp == stamp);
                if !fresh {
                    warm.push(Job { project, route: route.clone(), device: device.clone(), theme: theme.clone(), stamp: stamp.clone() });
                }
            }
            enqueue(warm, true);
        }
    }
    Ok(umbral::web::Json(serde_json::json!({ "ready": ready, "pending": pending, "unavailable": !available })).into_response())
}
