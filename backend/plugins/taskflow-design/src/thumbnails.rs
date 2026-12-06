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
/// Chromium; more would slow every other shot on the box).
pub const MAX_CONCURRENT: usize = 2;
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

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Job {
    project: i64,
    route: String,
    device: String,
    theme: String,
    stamp: String,
}

static INFLIGHT: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<Job>>> =
    std::sync::LazyLock::new(Default::default);
static PERMITS: std::sync::LazyLock<tokio::sync::Semaphore> =
    std::sync::LazyLock::new(|| tokio::sync::Semaphore::new(MAX_CONCURRENT));

/// How many renders are queued or running (for tests and diagnostics).
pub fn inflight_len() -> usize {
    INFLIGHT.lock().map(|s| s.len()).unwrap_or(0)
}

/// Is a renderer set up on this server?
pub fn renderer_available() -> bool {
    crate::screenshots::configured_renderer().is_some()
        && std::env::var("TASKFLOW_DESIGN_BASE_URL").is_ok_and(|u| !u.trim().is_empty())
}

/// Queue a render unless the same one is already queued or running.
fn enqueue(job: Job) {
    {
        let Ok(mut set) = INFLIGHT.lock() else { return };
        if !set.insert(job.clone()) {
            return;
        }
    }
    tokio::spawn(async move {
        let _permit = PERMITS.acquire().await;
        if let Err(e) = run(&job).await {
            eprintln!("design thumbnail failed: project {} route {}: {e}", job.project, job.route);
        }
        if let Ok(mut set) = INFLIGHT.lock() {
            set.remove(&job);
        }
    });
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
    let stamps = route_stamps(&crate::manifest::build(project, &files, 0));
    let available = renderer_available();
    let stored = DesignThumbnail::objects()
        .filter(design_thumbnail::PROJECT.eq(project))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let mut ready = serde_json::Map::new();
    let mut pending = Vec::new();
    for item in input.items {
        let Some(stamp) = stamps.get(&item.route) else { continue };
        let key = format!("{}|{}|{}", item.route, item.device, item.theme);
        let hit = stored
            .iter()
            .find(|t| t.route == item.route && t.device == item.device && t.theme == item.theme && &t.stamp == stamp);
        if let Some(t) = hit {
            ready.insert(key, serde_json::json!(umbral::orm::FileField::from(t.file.as_str()).url()));
        } else if available && crate::screenshots::viewport_for(&item.device).is_some() {
            enqueue(Job { project, route: item.route, device: item.device, theme: item.theme, stamp: stamp.clone() });
            pending.push(key);
        }
    }
    Ok(umbral::web::Json(serde_json::json!({ "ready": ready, "pending": pending, "unavailable": !available })).into_response())
}
