//! Phase 1 acceptance: storage + validator + composer + sandbox serving.
//!
//! The flow under test is the one the spec pins down: hand-written tokens.css,
//! one app-header.js, and two page fragments render as two styled pages with
//! working links between them — composed by the server, never by an agent.

mod support;

use serde_json::json;
use support::{TestApp, sample_header_component, sample_index_page, sample_settings_page, sample_tokens};
use taskflow_design::models::{DesignFile, DesignFileKind};
use umbral::orm::ForeignKey;

async fn seed_minimal_project(app: &TestApp) -> (i64, i64) {
    let (user, project) = app.create_member_with_project().await;
    (user.id, project)
}

/// PUT the three sample artifacts through the real HTTP path.
async fn seed_samples(user_id: i64, project_id: i64, app: &TestApp) {
    for (path, content) in [
        ("styles/tokens.css", sample_tokens()),
        ("components/app-header.js", sample_header_component()),
        ("pages/index.html", sample_index_page()),
        ("pages/settings.html", sample_settings_page()),
    ] {
        let res = app
            .put_json_as(
                user_id,
                &format!("/api/design/{project_id}/file"),
                &json!({ "path": path, "content": content }),
            )
            .await;
        assert_eq!(res.status(), 201, "seed write of {path} failed: {}", res.text());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn pages_render_as_styled_documents_with_working_links() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    seed_samples(user_id, project_id, &app).await;

    // A sandbox read token minted server-side (the chrome would embed this in
    // the artboard URL).
    let token = taskflow_design::sandbox::mint(project_id);

    // --- the index page -----------------------------------------------------
    let root = app.get_sandbox(&format!("/s/{token}/")).await;
    assert_eq!(root.status(), 200, "root page failed to serve");
    let html = root.text();

    // Full document shell, server-composed.
    assert!(html.starts_with("<!doctype html>"), "shell missing doctype");
    assert!(html.contains("<html lang=\"en\""), "shell missing html tag");
    assert!(html.contains("<body class="), "shell missing body");

    // Identical head: Tailwind browser build, tokens stylesheet, component
    // script, picker runtime. This is the anti-drift guarantee.
    assert!(html.contains("cdn.jsdelivr.net/npm/@tailwindcss/browser@4"));
    assert!(html.contains(&format!("/s/{token}/f/styles/tokens.css")));
    assert!(html.contains(&format!("/s/{token}/f/components/app-header.js")));
    assert!(html.contains("design:select"), "picker runtime not injected");

    // The fragment body with its internal link rewritten into the sandbox.
    assert!(html.contains("Dashboard"), "fragment content missing");
    assert!(
        html.contains(&format!("href=\"/s/{token}/settings\"")),
        "internal link was not rewritten into the sandbox namespace"
    );
    assert!(
        !html.contains("href=\"/settings\""),
        "raw /settings href leaked through unrewritten"
    );

    // Source annotation: elements carry data-src back to their page line.
    assert!(html.contains("data-src=\"pages/index.html:"), "no data-src annotation");

    // Sandbox headers present.
    let csp = root.header("content-security-policy").unwrap_or_default();
    assert!(csp.contains("connect-src 'self' https://cdn.jsdelivr.net"));

    // --- the settings page, reached the way a user would --------------------
    let settings = app.get_sandbox(&format!("/s/{token}/settings")).await;
    assert_eq!(settings.status(), 200);
    let shtml = settings.text();
    assert!(shtml.contains("Workspace name"));
    // Back-link works too — and lands on the BARE sandbox root, not on
    // `/s/{token}/`. Both forms serve (`serve_page_root` handles either), but
    // the composer emits the bare one because that is the form the chrome's
    // `sandboxUrl` builds for "/" (`design-api.ts`), so a followed link and the
    // chrome agree on the URL. Only the rewrite of a route-shaped href is at
    // stake here; this assertion used to pin the trailing slash.
    assert!(shtml.contains(&format!("href=\"/s/{token}\"")));
    assert!(!shtml.contains(&format!("href=\"/s/{token}/\"")));

    // Both pages share ONE head — same tokens URL, same component script URL.
    let head_of = |doc: &str| doc.split("<body").next().unwrap_or("").to_string();
    assert_eq!(head_of(&html), head_of(&shtml), "heads drifted between pages");
}

#[tokio::test(flavor = "multi_thread")]
async fn composed_head_includes_thin_scrollbar_css() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    seed_samples(user_id, project_id, &app).await;

    let token = taskflow_design::sandbox::mint(project_id);
    let root = app.get_sandbox(&format!("/s/{token}/")).await;
    assert_eq!(root.status(), 200);
    let html = root.text();

    // Small-device previews must scroll with a thin/overlay scrollbar, not
    // the ~16px OS desktop scrollbar, inside the fixed device width. Scoped
    // to the composed sandbox document only.
    assert!(
        html.contains("::-webkit-scrollbar"),
        "composed head missing webkit thin-scrollbar rule"
    );
    assert!(
        html.contains("scrollbar-width"),
        "composed head missing standard thin-scrollbar property"
    );
    // Phone-width previews must hide the track entirely (overlay-style), like a
    // real phone — a visible track inside a 390px frame reads as chaos.
    assert!(
        html.contains("@media (max-width: 500px)"),
        "composed head missing phone-width scrollbar media query"
    );
    assert!(
        html.contains("scrollbar-width: none"),
        "composed head missing phone-width scrollbar-hide rule"
    );
    // The sandbox <body> must paint the shadcn background/foreground tokens, not
    // the removed legacy --bg/--fg (which no longer resolve → transparent body,
    // breaking dark mode around the page content). Scoped to the <body> tag so a
    // sample page/component that references other vars can't skew the check.
    let body_tag = html
        .split_once("<body")
        .and_then(|(_, rest)| rest.split_once('>').map(|(attrs, _)| attrs))
        .expect("composed document has a <body> tag");
    assert!(
        body_tag.contains("bg-[var(--background)]") && body_tag.contains("text-[var(--foreground)]"),
        "composed body must use shadcn --background/--foreground tokens, got: {body_tag}"
    );
    assert!(
        !body_tag.contains("var(--bg)") && !body_tag.contains("var(--fg)"),
        "composed <body> still references removed legacy --bg/--fg tokens: {body_tag}"
    );
}

/// `<ui-*>` primitives are expanded server-side during composition: a page
/// fragment stored with a `<ui-accordion>` tag must be served as real
/// `<details>`/`<summary>` markup, never with the raw primitive tag surviving
/// into the sandbox document. The page-validation allowlist for these tags
/// (Task 5) has not landed yet, so this seeds the fragment directly through
/// the ORM rather than the HTTP write path, which would still reject the
/// unregistered `<ui-accordion>` custom element.
#[tokio::test(flavor = "multi_thread")]
async fn ui_accordion_primitive_expands_during_compose() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    let _ = user_id;

    DesignFile::objects()
        .create(DesignFile {
            id: 0,
            project: ForeignKey::new(project_id),
            kind: DesignFileKind::Token,
            path: "styles/tokens.css".to_string(),
            content: sample_tokens(),
            version: 1,
            updated_by: "operator:seed".to_string(),
            created_at: None,
            updated_at: None,
            deleted_at: None,
        })
        .await
        .expect("seed tokens.css");

    DesignFile::objects()
        .create(DesignFile {
            id: 0,
            project: ForeignKey::new(project_id),
            kind: DesignFileKind::Page,
            path: "pages/index.html".to_string(),
            content: r#"<main class="p-4"><ui-accordion title="Q">A</ui-accordion></main>"#
                .to_string(),
            version: 1,
            updated_by: "operator:seed".to_string(),
            created_at: None,
            updated_at: None,
            deleted_at: None,
        })
        .await
        .expect("seed page with ui-accordion");

    let token = taskflow_design::sandbox::mint(project_id);
    let root = app.get_sandbox(&format!("/s/{token}/")).await;
    assert_eq!(root.status(), 200, "root page failed to serve");
    let html = root.text();

    assert!(html.contains("<details"), "primitive was not expanded: {html}");
    assert!(
        !html.contains("<ui-accordion"),
        "raw <ui-accordion> tag leaked into composed output: {html}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn manifest_reports_routes_components_and_usage() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    seed_samples(user_id, project_id, &app).await;

    let m = app
        .get_as(user_id, &format!("/api/design/{project_id}/manifest"))
        .await;
    assert_eq!(m.status(), 200);
    let v = m.json();

    let routes = v["routes"].as_array().expect("routes array");
    let route_paths: Vec<&str> = routes.iter().map(|r| r["path"].as_str().unwrap()).collect();
    assert!(route_paths.contains(&"/"));
    assert!(route_paths.contains(&"/settings"));

    let components = v["components"].as_array().expect("components array");
    assert_eq!(components.len(), 1);
    let header = &components[0];
    assert_eq!(header["name"], "app-header");
    assert_eq!(header["usedOn"].as_array().map(|a| a.len()), Some(2));
    assert_eq!(header["usageCount"], 2, "app-header used once per page");
    assert!(
        header["attrs"].as_array().unwrap().iter().any(|a| a == "title"),
        "observedAttributes not parsed"
    );
}

// ---------------------------------------------------------------------------
// Validator rejections over the wire
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
async fn full_document_is_rejected() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    let res = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({ "path": "pages/broken.html", "content": "<!doctype html><html><head></head><body><p>x</p></body></html>" }),
        )
        .await;
    assert_eq!(res.status(), 422);
    let v = res.json();
    assert_eq!(v["ok"], false);
    assert_eq!(v["errors"][0]["rule"], "full-document");
}

/// The `<script src` marker is a LITERAL SUBSTRING, not a tag rule — so it is a
/// shell-ownership proxy rather than a bound on what a page may load, which is
/// what the CSP note in `composer.rs` now says about it.
///
/// Pinned so that note cannot quietly become false: a validator that grows a real
/// check for a remote script (an attribute read, a tag-boundary rule) makes this
/// test fail, and that failure is the prompt to rewrite the note.
#[tokio::test(flavor = "multi_thread")]
async fn the_script_src_marker_is_a_literal_substring_not_a_tag_rule() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;

    // The spelling the marker catches.
    let refused = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "pages/remote.html",
                "content": "<script src=\"https://cdn.example/x.js\"></script>"
            }),
        )
        .await;
    assert_eq!(refused.status(), 422);
    assert_eq!(refused.json()["errors"][0]["rule"], "full-document");

    // The same intent, one attribute later: accepted, and (under the sandbox
    // CSP's `script-src … https:`) it loads. This is the assertion the note
    // above is about.
    let accepted = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "pages/remote.html",
                "content": "<script type=\"module\" src=\"https://cdn.example/x.js\"></script>"
            }),
        )
        .await;
    assert_eq!(
        accepted.status(),
        201,
        "the marker is a substring rule; this shape is outside it: {}",
        accepted.text()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn raw_layout_tag_is_rejected_with_suggestion() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    // Register nothing; even WITH a registry this page is wrong because it
    // uses <header> directly instead of <app-header>.
    let res = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "pages/dash.html",
                "content": "<div>\n  <header class=\"flex\">Top</header>\n</div>"
            }),
        )
        .await;
    assert_eq!(res.status(), 422);
    let v = res.json();
    assert_eq!(v["errors"][0]["rule"], "raw-layout-tag");
    assert_eq!(v["errors"][0]["line"], 2, "error must carry the offending line");
    assert_eq!(v["errors"][0]["suggest"], "<app-header></app-header>");
}

#[tokio::test(flavor = "multi_thread")]
async fn unknown_custom_element_names_the_registration_path() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    let res = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "pages/dash.html",
                "content": "<fancy-widget>hi</fancy-widget>"
            }),
        )
        .await;
    assert_eq!(res.status(), 422);
    let msg = res.json()["errors"][0]["message"].as_str().unwrap().to_string();
    assert!(msg.contains("unknown component: fancy-widget"), "{msg}");
    assert!(msg.contains("design_write_component"), "{msg}");
}

#[tokio::test(flavor = "multi_thread")]
async fn ui_primitive_tags_validate_without_registration() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;

    for (path, content) in [
        (
            "pages/accordion.html",
            "<ui-accordion title=\"x\">y</ui-accordion>",
        ),
        (
            "pages/dialog.html",
            "<ui-dialog trigger=\"Open\"><ui-dialog-title>Hi</ui-dialog-title>\
             <ui-dialog-body>Body</ui-dialog-body></ui-dialog>",
        ),
        (
            "pages/tabs.html",
            "<ui-tabs><ui-tab label=\"One\">first</ui-tab></ui-tabs>",
        ),
    ] {
        let res = app
            .put_json_as(
                user_id,
                &format!("/api/design/{project_id}/file"),
                &json!({ "path": path, "content": content }),
            )
            .await;
        assert_eq!(res.status(), 201, "{path} rejected: {}", res.text());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn unknown_ui_tag_names_the_stray_primitive() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    let res = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "pages/dash.html",
                "content": "<ui-bogus>hi</ui-bogus>"
            }),
        )
        .await;
    assert_eq!(res.status(), 422);
    let v = res.json();
    assert_eq!(v["errors"][0]["rule"], "unknown-ui-primitive");
    let msg = v["errors"][0]["message"].as_str().unwrap().to_string();
    assert!(msg.contains("ui-bogus"), "{msg}");
    assert!(msg.contains("ui-accordion"), "{msg}");
}

#[tokio::test(flavor = "multi_thread")]
async fn arbitrary_tailwind_values_are_rejected_with_token_hint() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    // app-header IS registered here so only the raw-colour rule can fire.
    app.put_json_as(
        user_id,
        &format!("/api/design/{project_id}/file"),
        &json!({ "path": "components/app-header.js", "content": sample_header_component() }),
    )
    .await;

    let res = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "pages/dash.html",
                "content": "<div class=\"bg-[#3b82f6] p-[13px]\"><app-header title=\"x\"></app-header></div>"
            }),
        )
        .await;
    assert_eq!(res.status(), 422);
    let e = &res.json()["errors"][0];
    assert_eq!(e["rule"], "raw-color");
    let msg = e["message"].as_str().unwrap();
    assert!(msg.contains("semantic class") || msg.contains("design_guide"), "message must mention semantic classes: {msg}");

    // px spacing values are caught by the same rule.
    let res2 = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "pages/dash.html",
                "content": "<div class=\"mt-[42px]\"><app-header title=\"x\"></app-header></div>"
            }),
        )
        .await;
    assert_eq!(res2.status(), 422);
}

#[tokio::test(flavor = "multi_thread")]
async fn hex_in_style_attribute_is_rejected() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    app.put_json_as(
        user_id,
        &format!("/api/design/{project_id}/file"),
        &json!({ "path": "components/app-header.js", "content": sample_header_component() }),
    )
    .await;

    let res = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "pages/dash.html",
                "content": "<div style=\"background:#ff00aa\"><app-header title=\"x\"></app-header></div>"
            }),
        )
        .await;
    assert_eq!(res.status(), 422);
    assert_eq!(res.json()["errors"][0]["rule"], "style-hex");
}

#[tokio::test(flavor = "multi_thread")]
async fn inline_style_block_is_rejected() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    let res = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({ "path": "pages/dash.html", "content": "<style>.x{color:red}</style><p>hi</p>" }),
        )
        .await;
    assert_eq!(res.status(), 422);
    assert_eq!(res.json()["errors"][0]["rule"], "inline-style-block");
}

#[tokio::test(flavor = "multi_thread")]
async fn build_tooling_paths_are_rejected() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    for path in ["package.json", "components/tailwind.config.js", "pages/util.mjs"] {
        let res = app
            .put_json_as(
                user_id,
                &format!("/api/design/{project_id}/file"),
                &json!({ "path": path, "content": "{}" }),
            )
            .await;
        assert_eq!(res.status(), 422, "{path} must be rejected");
        assert_eq!(res.json()["errors"][0]["rule"], "path", "{path}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn traversal_and_nesting_are_rejected() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    for path in ["../escape.html", "pages/deep/er/thing.html", "components/deep/x.js", "pages/preview/x.html", "/abs.html", "pages\\win.html"] {
        let res = app
            .put_json_as(
                user_id,
                &format!("/api/design/{project_id}/file"),
                &json!({ "path": path, "content": "<p>hi</p>" }),
            )
            .await;
        assert_eq!(res.status(), 422, "{path} must be rejected");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn component_rules_enforce_one_define_matching_filename() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;

    // Name mismatch.
    let res = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "components/app-footer.js",
                "content": "customElements.define('app-header', class extends HTMLElement {});"
            }),
        )
        .await;
    assert_eq!(res.status(), 422);
    assert_eq!(res.json()["errors"][0]["rule"], "define-name");

    // Banned API.
    let res2 = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "components/app-bad.js",
                "content": "customElements.define('app-bad', class extends HTMLElement { connectedCallback(){ fetch('/etc'); } });"
            }),
        )
        .await;
    assert_eq!(res2.status(), 422);
    assert_eq!(res2.json()["errors"][0]["rule"], "banned-api");

    // Shadow DOM ban (Tailwind's scanner cannot see shadow content).
    let res3 = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "components/app-shadow.js",
                "content": "customElements.define('app-shadow', class extends HTMLElement { connectedCallback(){ this.attachShadow({mode:'open'}); } });"
            }),
        )
        .await;
    assert_eq!(res3.status(), 422);

    // Oversized file warns but does NOT reject.
    let filler = "// padding\n".repeat(700); // ~7.7 KB > 6 KB soft cap
    let ok = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "components/app-big.js",
                "content": format!("{filler}customElements.define('app-big', class extends HTMLElement {{}});")
            }),
        )
        .await;
    assert_eq!(ok.status(), 201, "oversize warns, never rejects");
    let warnings = ok.json()["warnings"].as_array().cloned().unwrap_or_default();
    assert!(warnings.iter().any(|w| w["rule"] == "component-size"));
}

#[tokio::test(flavor = "multi_thread")]
async fn tokens_must_carry_a_theme_block_and_no_remote_import() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;

    let no_theme = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({ "path": "styles/tokens.css", "content": ":root { --x: 1; }" }),
        )
        .await;
    assert_eq!(no_theme.status(), 422);
    assert_eq!(no_theme.json()["errors"][0]["rule"], "missing-theme");

    let remote = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({ "path": "styles/tokens.css", "content": "@theme { --bg: #fff; }\n@import url(https://evil.example/x.css);" }),
        )
        .await;
    assert_eq!(remote.status(), 422);
    assert_eq!(remote.json()["errors"][0]["rule"], "remote-import");

    // The TEXT, not only the rule. This message is read by an agent at the
    // moment it has already been refused once, and until recently it sent that
    // agent to `assets/` — which admits image extensions only — so the advice it
    // gave could not be followed and the agent had no way to find that out. The
    // wording is the deliverable here, and nothing else asserts it: a later edit
    // putting the old advice back would leave every rule assertion green, and
    // the only thing standing between the two is that nobody edits the string.
    let message = remote.json()["errors"][0]["message"]
        .as_str()
        .expect("a refusal carries a message")
        .to_string();
    assert!(
        message.contains("styles/resources.json"),
        "the refusal must name where a font can actually go: {message}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn tokens_json_is_validated_as_json_not_css() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;

    // A well-formed tokens.json document is accepted.
    let valid = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "styles/tokens.json",
                "content": r##"{"version":1,"categories":{"colors":{"accent":{"light":"#6366f1","dark":"#818cf8"}}}}"##
            }),
        )
        .await;
    assert_eq!(valid.status(), 201, "valid tokens.json should be accepted: {}", valid.text());

    // Malformed JSON is rejected with a clear rule, not silently coerced.
    let malformed = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({ "path": "styles/tokens.json", "content": "{not json" }),
        )
        .await;
    assert_eq!(malformed.status(), 422);
    assert_eq!(malformed.json()["errors"][0]["rule"], "invalid-json");

    // A token value smuggling a remote URL is rejected, mirroring the CSS
    // @import ban.
    let remote = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({
                "path": "styles/tokens.json",
                "content": r#"{"version":1,"categories":{"custom":{"--x":{"light":"url(https://evil.example/x.css)"}}}}"#
            }),
        )
        .await;
    assert_eq!(remote.status(), 422);
    assert_eq!(remote.json()["errors"][0]["rule"], "remote-url");

    // The other half of the same pair, asserted the same way and for the same
    // reason: both messages used to send an agent to `assets/` for a font, and
    // the rule alone does not pin a word of what either one says.
    let message = remote.json()["errors"][0]["message"]
        .as_str()
        .expect("a refusal carries a message")
        .to_string();
    assert!(
        message.contains("styles/resources.json"),
        "the refusal must name where a font can actually go: {message}"
    );
}

// ---------------------------------------------------------------------------
// Versioning + concurrency
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
async fn base_version_conflict_returns_409_with_current_content() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;

    let first = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({ "path": "pages/index.html", "content": "<p>v1</p>" }),
        )
        .await;
    assert_eq!(first.status(), 201);
    let version1 = first.json()["file"]["version"].as_i64().unwrap();

    // Stale writer: still holds base_version=1 while another write landed.
    app.put_json_as(
        user_id,
        &format!("/api/design/{project_id}/file"),
        &json!({ "path": "pages/index.html", "content": "<p>v2</p>", "base_version": version1 }),
    )
    .await;
    let stale = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({ "path": "pages/index.html", "content": "<p>v3-from-stale-agent</p>", "base_version": version1 }),
        )
        .await;
    assert_eq!(stale.status(), 409, "stale base must conflict");
    let v = stale.json();
    assert_eq!(v["error"], "version_conflict");
    assert_eq!(v["current_version"], 2);
    assert_eq!(v["current_content"], "<p>v2</p>", "conflict carries current content");

    // Correct base succeeds and bumps the version monotonically.
    let fresh = app
        .put_json_as(
            user_id,
            &format!("/api/design/{project_id}/file"),
            &json!({ "path": "pages/index.html", "content": "<p>v3</p>", "base_version": 2 }),
        )
        .await;
    assert_eq!(fresh.status(), 201);
    assert_eq!(fresh.json()["file"]["version"], 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn files_listing_hides_content_but_file_endpoint_serves_it() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    seed_samples(user_id, project_id, &app).await;

    let list = app
        .get_as(user_id, &format!("/api/design/{project_id}/files"))
        .await;
    assert_eq!(list.status(), 200);
    let rows = list.json().as_array().cloned().unwrap_or_default();
    assert_eq!(rows.len(), 4);
    let text = serde_json::to_string(&list.json()).unwrap();
    assert!(
        !text.contains("customElements.define('app-header'"),
        "listing must not leak content"
    );
    let summary = rows.iter().find(|r| r["path"] == "components/app-header.js").unwrap();
    assert_eq!(summary["version"], 1);
    let by = summary["updated_by"].as_str().unwrap();
    assert!(
        by.starts_with("operator:"),
        "operator writes are attributed, got {by}"
    );

    let one = app
        .get_as(
            user_id,
            &format!("/api/design/{project_id}/file?path=components/app-header.js"),
        )
        .await;
    assert_eq!(one.status(), 200);
    assert!(one.json()["content"].as_str().unwrap().contains("app-header"));
}

// ---------------------------------------------------------------------------
// The external resource document
// ---------------------------------------------------------------------------

/// `styles/resources.json` is a `DesignFile` row of kind `Token`, like
/// `styles/tokens.json`. That reuse is the plan's point, and it is also the
/// trap this test exists for: the kind's extension gate, and the dispatch that
/// picks a content validator, both keyed on the tokens filename, so the
/// resources document was refused as a path before any of its own rules ran.
/// A refusal for the wrong reason reads exactly like a working gate, so the
/// write goes through the real route here and the REFUSAL RULE is asserted —
/// `resources`, never `extension`.
#[tokio::test(flavor = "multi_thread")]
async fn resource_document_saves_and_dangerous_schemes_are_refused_by_its_own_rule() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    let url = format!("/api/design/{project_id}/file");

    let save = |doc: serde_json::Value| json!({
        "path": "styles/resources.json",
        "content": serde_json::to_string(&doc).expect("doc serialises"),
    });

    // A valid document — the Google Fonts triple — must be saveable at all.
    let res = app
        .put_json_as(
            user_id,
            &url,
            &save(json!({
                "version": 1,
                "sets": [{
                    "id": "set_Inter",
                    "name": "Inter",
                    "enabled": true,
                    "links": [
                        { "rel": "preconnect", "href": "https://fonts.googleapis.com" },
                        { "rel": "preconnect", "href": "https://fonts.gstatic.com", "crossorigin": true },
                        { "rel": "stylesheet",
                          "href": "https://fonts.googleapis.com/css2?family=Inter&display=swap" },
                    ],
                }],
            })),
        )
        .await;
    assert_eq!(res.status(), 201, "a valid resources document was not saved: {}", res.text());

    // A dangerous scheme, in mixed case, refused by the resources validator.
    let res = app
        .put_json_as(
            user_id,
            &url,
            &save(json!({
                "version": 1,
                "sets": [{
                    "id": "set_Bad",
                    "name": "Bad",
                    "enabled": true,
                    "links": [{ "rel": "stylesheet", "href": "JaVaScRiPt:alert(1)" }],
                }],
            })),
        )
        .await;
    assert_eq!(res.status(), 422);
    let v = res.json();
    assert_eq!(v["ok"], false);
    assert_eq!(
        v["errors"][0]["rule"], "resources",
        "refused for the wrong reason — the path gate, not the scheme rule: {v}"
    );
    let message = v["errors"][0]["message"].as_str().unwrap();
    assert!(message.contains("not an https address"), "unexpected message: {message}");
    assert!(message.contains("JaVaScRiPt:alert(1)"), "the offending url is not echoed: {message}");

    // The tokens document keeps its own rules: a resources-shaped body written
    // to tokens.json is still judged as tokens, not as resources.
    let res = app
        .put_json_as(user_id, &url, &json!({ "path": "styles/tokens.json", "content": "{}" }))
        .await;
    assert_eq!(res.status(), 422);
    assert_eq!(res.json()["errors"][0]["rule"], "invalid-json");
}

// ---------------------------------------------------------------------------
// Sandbox token security
// ---------------------------------------------------------------------------

#[test]
fn sandbox_token_rejects_forgery_and_expiry() {
    assert_eq!(taskflow_design::sandbox::verify("not-a-token"), None);
    let tok = taskflow_design::sandbox::mint(7);
    assert_eq!(taskflow_design::sandbox::verify(&tok), Some(7));
    let forged = tok.replacen("7.", "8.", 1);
    assert_ne!(taskflow_design::sandbox::verify(&forged), Some(8));
}

// #1061: apps. A page may sit in one app folder; the app's home is `/<app>/`,
// its pages `/<app>/<page>`, both in the manifest with their app and both
// served by the sandbox, with links between them rewritten.
#[tokio::test(flavor = "multi_thread")]
async fn app_pages_are_listed_served_and_linked() {
    let app = TestApp::new().await;
    let (user_id, project_id) = seed_minimal_project(&app).await;
    for (path, content) in [
        ("pages/admin/index.html", r#"<main><h1>Admin home</h1><a href="/admin/users">Users</a></main>"#),
        ("pages/admin/users.html", r#"<main><h1>Admin users</h1><a href="/admin">Back</a></main>"#),
    ] {
        let res = app
            .put_json_as(user_id, &format!("/api/design/{project_id}/file"), &json!({ "path": path, "content": content }))
            .await;
        assert_eq!(res.status(), 201, "write of {path} failed: {}", res.text());
    }

    let manifest = app.get_as(user_id, &format!("/api/design/{project_id}/manifest")).await.json();
    let routes = manifest["routes"].as_array().expect("routes");
    let home = routes.iter().find(|r| r["path"] == "/admin/").expect("the admin home is a route");
    assert_eq!(home["app"], "admin");
    assert_eq!(home["title"], "Admin");
    let users = routes.iter().find(|r| r["path"] == "/admin/users").expect("an admin page is a route");
    assert_eq!(users["app"], "admin");
    assert_eq!(users["file"], "pages/admin/users.html");
    for r in routes.iter().filter(|r| !r["path"].as_str().unwrap_or("").starts_with("/admin")) {
        assert!(r["app"].is_null(), "default-app pages carry no app: {r}");
    }

    let token = taskflow_design::sandbox::mint(project_id);
    let home_html = app.get_sandbox(&format!("/s/{token}/admin/")).await;
    assert_eq!(home_html.status(), 200, "the app home serves");
    let home_html = home_html.text();
    assert!(home_html.contains("Admin home"));
    assert!(home_html.contains(&format!("href=\"/s/{token}/admin/users\"")), "app link rewritten: {home_html}");

    let users_html = app.get_sandbox(&format!("/s/{token}/admin/users")).await;
    assert_eq!(users_html.status(), 200, "an app page serves");
    let users_html = users_html.text();
    assert!(users_html.contains("Admin users"));
    // `/admin` (no page of that name) is the app's home.
    assert!(users_html.contains(&format!("href=\"/s/{token}/admin/\"")), "home link rewritten: {users_html}");

    assert_eq!(app.get_sandbox(&format!("/s/{token}/admin/missing")).await.status(), 404);
}
