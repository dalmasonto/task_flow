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
