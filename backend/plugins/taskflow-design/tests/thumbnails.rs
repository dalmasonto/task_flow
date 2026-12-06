//! Server thumbnails (design page performance, 2026-12-06): one small image per
//! (route, device, theme), rendered once per version stamp, so the canvas shows
//! pictures instead of building snapshots in the browser.

mod support;

use serde_json::json;
use support::TestApp;

async fn seed(app: &TestApp, user: i64, project: i64, path: &str, content: &str) {
    let res = app
        .put_json_as(user, &format!("/api/design/{project}/file"), &json!({ "path": path, "content": content }))
        .await;
    assert_eq!(res.status(), 201, "seed {path}: {}", res.text());
}

/// The server's stamp must byte-match the frontend's `routeVisualStamps`:
/// `{route version}|{tokens version}|{resources version}|{sorted name@version,…}`.
#[tokio::test(flavor = "multi_thread")]
async fn route_stamps_match_the_frontend_formula() {
    let app = TestApp::new().await;
    let (user, project) = app.create_member_with_project().await;
    seed(&app, user.id, project, "components/app-header.js", &support::sample_header_component()).await;
    seed(&app, user.id, project, "pages/index.html", "<main><app-header></app-header></main>").await;
    seed(&app, user.id, project, "pages/about.html", "<main>plain</main>").await;
    seed(&app, user.id, project, "pages/index.html", "<main><app-header></app-header> v2</main>").await;

    let files = taskflow_design::store::list_files(project).await;
    let m = taskflow_design::manifest::build(project, &files, 0);
    let stamps = taskflow_design::thumbnails::route_stamps(&m);
    let index = m.routes.iter().find(|r| r.path == "/").expect("index route");
    let header = m.components.iter().find(|c| c.name == "app-header").expect("component");
    assert_eq!(
        stamps["/"],
        format!("{}|{}|{}|app-header@{}", index.version, m.tokens_version, m.resources_version, header.version)
    );
    let about = m.routes.iter().find(|r| r.path == "/about").expect("about route");
    assert_eq!(stamps["/about"], format!("{}|{}|{}|", about.version, m.tokens_version, m.resources_version));
}

fn png(width: u32, height: u32) -> Vec<u8> {
    let img = image::RgbaImage::from_pixel(width, height, image::Rgba([20, 100, 220, 255]));
    let mut out = std::io::Cursor::new(Vec::new());
    img.write_to(&mut out, image::ImageFormat::Png).unwrap();
    out.into_inner()
}

#[test]
fn to_thumbnail_fits_480_wide() {
    let webp = taskflow_design::thumbnails::to_thumbnail(&png(1000, 2000)).expect("thumbnail");
    let back = image::load_from_memory_with_format(&webp, image::ImageFormat::WebP).expect("a WebP");
    assert_eq!((back.width(), back.height()), (480, 960));
    // Already small: kept as is.
    let small = taskflow_design::thumbnails::to_thumbnail(&png(300, 200)).unwrap();
    let back = image::load_from_memory_with_format(&small, image::ImageFormat::WebP).unwrap();
    assert_eq!((back.width(), back.height()), (300, 200));
}

/// A stub renderer: sleeps, then copies a real PNG to `--out`.
fn write_stub(sleep_s: f64) -> String {
    let n = umbral_testing::seq();
    let src = std::env::temp_dir().join(format!("thumb-src-{n}.png"));
    std::fs::write(&src, png(1000, 2000)).unwrap();
    let path = std::env::temp_dir().join(format!("thumb-render-{n}.sh"));
    std::fs::write(
        &path,
        format!(
            "#!/bin/sh\nwhile [ $# -ge 2 ]; do [ \"$1\" = --out ] && out=\"$2\"; shift 2; done\nsleep {sleep_s}\ncp {} \"$out\"\n",
            src.display()
        ),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path.to_string_lossy().to_string()
}

fn key(route: &str) -> String {
    format!("{route}|iphone-16-pro|light")
}

/// One test, in order, because the renderer is configured through the
/// process environment: unconfigured → unavailable; configured → a missing
/// picture is queued once however often it is asked for, then becomes ready;
/// a stored picture at the current stamp is ready at once; routes the manifest
/// lacks are ignored; an outsider gets 404.
#[tokio::test(flavor = "multi_thread")]
async fn the_thumbnail_endpoint() {
    let app = TestApp::new().await;
    let (user, project) = app.create_member_with_project().await;
    seed(&app, user.id, project, "pages/index.html", "<main>home</main>").await;
    seed(&app, user.id, project, "pages/about.html", "<main>about</main>").await;
    let url = format!("/api/design/{project}/thumbnails");
    let ask = |routes: &[&str]| {
        json!({ "items": routes.iter().map(|r| json!({ "route": r, "device": "iphone-16-pro", "theme": "light" })).collect::<Vec<_>>() })
    };

    // SAFETY (edition 2024): no other thread of this test binary reads these.
    unsafe {
        std::env::remove_var("TASKFLOW_DESIGN_RENDERER");
        std::env::remove_var("TASKFLOW_DESIGN_BASE_URL");
    }
    let r = app.post_json_as(user.id, &url, &ask(&["/"])).await;
    assert_eq!(r.status(), 200, "{}", r.text());
    assert_eq!(r.json()["unavailable"], true);
    assert_eq!(r.json()["pending"], json!([]));

    unsafe {
        std::env::set_var("TASKFLOW_DESIGN_RENDERER", write_stub(1.0));
        std::env::set_var("TASKFLOW_DESIGN_BASE_URL", "http://127.0.0.1:1");
    }
    let r = app.post_json_as(user.id, &url, &ask(&["/", "/missing"])).await;
    let body = r.json();
    assert_eq!(body["unavailable"], false);
    assert_eq!(body["pending"], json!([key("/")]), "the unknown route is in neither list: {body}");
    assert!(body["ready"].as_object().unwrap().is_empty());
    let again = app.post_json_as(user.id, &url, &ask(&["/"])).await.json();
    assert_eq!(again["pending"], json!([key("/")]));
    assert_eq!(taskflow_design::thumbnails::inflight_count(project, "/"), 1, "asked twice, queued once");
    // The rest of the project is rendered in the background, so panning to a
    // screen nobody asked for yet finds its picture ready.
    assert_eq!(taskflow_design::thumbnails::inflight_count(project, "/about"), 1, "the rest is warmed in the background");

    // The render lands; the picture is ready under a media url.
    let mut ready = serde_json::Value::Null;
    for _ in 0..60 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let b = app.post_json_as(user.id, &url, &ask(&["/"])).await.json();
        if b["ready"].get(key("/")).is_some() {
            ready = b;
            break;
        }
    }
    let first = ready["ready"][key("/")].as_str().expect("ready after the render").to_string();
    let row = taskflow_design::thumbnails::current(project, "/", "iphone-16-pro", "light").await.expect("row");
    assert!(first.ends_with(&row.file), "{first} names the stored file {}", row.file);

    // A write moves the stamp: pending again, and re-rendered to a new file.
    seed(&app, user.id, project, "pages/index.html", "<main>home v2</main>").await;
    let b = app.post_json_as(user.id, &url, &ask(&["/"])).await.json();
    assert_eq!(b["pending"], json!([key("/")]), "stale after a write: {b}");

    // Only the project's own themes are rendered: a made-up theme name would
    // otherwise queue (and warm) a whole project's worth of renders per name.
    let bogus = json!({ "items": [{ "route": "/about", "device": "iphone-16-pro", "theme": "made-up-1" }] });
    let b = app.post_json_as(user.id, &url, &bogus).await.json();
    assert_eq!(b["pending"], json!([]), "an undeclared theme is ignored: {b}");

    let (outsider, _) = app.create_member_with_project().await;
    assert_eq!(app.post_json_as(outsider.id, &url, &ask(&["/"])).await.status(), 404);
}

/// Screens someone is looking at go first, the newest request ahead of older
/// ones (a pan makes the new view jump the queue), and warming only when no
/// one is waiting. A screen asked for while it waits in the warm-up moves up.
#[test]
fn the_render_queue_serves_the_newest_view_first() {
    use taskflow_design::thumbnails::RenderQueue;
    let mut q: RenderQueue<&str> = RenderQueue::default();
    q.background("a");
    q.background("b");
    q.request(["x", "y"]);
    q.request(["p", "b"]);
    let order: Vec<&str> = std::iter::from_fn(|| q.pop()).collect();
    assert_eq!(order, vec!["p", "b", "x", "y", "a"]);
}
