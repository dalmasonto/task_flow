//! Manifest derivation — the registry every consumer (composer, MCP tools,
//! chrome) reads instead of listing files.
//!
//! `manifest.json` in the spec is a DERIVED artifact: rows are the storage, and
//! this module rebuilds the manifest shape on every read/write. `usedOn` is
//! computed by scanning page fragments for registered custom-element tags; it
//! powers the blast-radius warning in the comment flow and the write response
//! that tells an agent how many routes it just touched. It is not optional.

use serde::Serialize;
use serde_json::Value;

use crate::models::{DesignFile, DesignFileKind};
use crate::resources::{self, ResourceLink};
use crate::tokens::{TokensDoc, category_to_var_name};

#[derive(Debug, Clone, Serialize)]
pub struct RouteEntry {
    /// URL path served inside the sandbox frame: `/`, `/settings`, or an app's
    /// `/admin/` (home) and `/admin/users` (#1061).
    pub path: String,
    /// #1061: the app this page belongs to; `None` for the default app.
    pub app: Option<String>,
    /// The page fragment backing it.
    pub file: String,
    /// Human title derived from the filename (`settings.html` → `Settings`).
    pub title: String,
    /// #665: the page file's row version. The chrome keys its cached board
    /// snapshots on this (with the versions below), so a stale image of a
    /// route cannot outlive the write that changed it.
    pub version: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentEntry {
    pub name: String,
    pub file: String,
    /// Attributes declared via `static get observedAttributes` — best-effort
    /// parse, purely informational for the registry UI and tool output.
    pub attrs: Vec<String>,
    /// Routes whose fragment uses this component. The blast radius.
    pub used_on: Vec<String>,
    /// Total number of times the tag appears across all fragments.
    pub usage_count: usize,
    /// #665: the component file's row version, for the same snapshot keys as
    /// [`RouteEntry::version`] — a component used on a route is one of that
    /// route's inputs.
    pub version: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenGroup {
    pub name: String,
    /// `--name: value` entries (the light/default value), in source order.
    /// Back-compat: existing consumers that only read `variables` keep
    /// working unchanged after the tokens.json rework (this is still the
    /// light value, exactly as when it was parsed straight from CSS).
    pub variables: Vec<(String, String)>,
    /// Dark-mode override for the tokens in this group that HAVE one, as
    /// `(name, dark_value)` pairs — a subset of `variables` by name (not
    /// index-aligned; look up by name). Additive field: empty (and omitted
    /// from JSON) when nothing in the group has a dark override, which is
    /// always true for the legacy-tokens.css fallback path, so a manifest
    /// built from legacy CSS serializes identically to before this change.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub variables_dark: Vec<(String, String)>,
}

/// #619: one of the project's themes, for the canvas theme switcher.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ThemeInfo {
    pub name: String,
    pub label: String,
    /// #626: `light` | `dark` | null (automatic) — `TokensDoc::theme_appearance`.
    /// Serialised as null rather than omitted, so a reader can tell
    /// "automatic" from "a backend that predates appearance".
    pub appearance: Option<String>,
    /// What the switcher's swatch shows: the theme's resolved primary and background.
    pub swatch: ThemeSwatch,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ThemeSwatch {
    pub primary: Option<String>,
    pub background: Option<String>,
}

/// The project's themes, light first, labelled, with swatches resolved from
/// the EFFECTIVE tokens (a theme that does not set a colour shows light's,
/// defaults included).
pub fn theme_infos(effective: &TokensDoc) -> Vec<ThemeInfo> {
    effective
        .declared_themes()
        .into_iter()
        .map(|name| ThemeInfo {
            label: effective.theme_label(&name),
            appearance: effective.theme_appearance(&name),
            swatch: ThemeSwatch {
                primary: effective.resolve_var("--primary", &name).map(str::to_string),
                background: effective.resolve_var("--background", &name).map(str::to_string),
            },
            name,
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignManifest {
    pub project: i64,
    pub routes: Vec<RouteEntry>,
    pub components: Vec<ComponentEntry>,
    pub tokens: Vec<TokenGroup>,
    /// Monotonic stamp bumped on every accepted write so consumers can cheaply
    /// detect "manifest changed" without diffing.
    pub revision: i64,
    /// #665: the token document's row version (tokens.json, else the legacy
    /// tokens.css), 0 when there is no such row. Every route's render depends
    /// on it, so a snapshot cache keys on it for the whole project.
    pub tokens_version: i64,
    /// #665: the external resources document's row version, 0 when absent.
    /// Separate from `tokens_version` because they change independently: one
    /// shared maximum would MISS a change to the lower-versioned file — and a
    /// missed change means a stale snapshot that looks like a fresh one.
    pub resources_version: i64,
    /// The project's external resources — web fonts and their companion links —
    /// as `(is_script, link)` pairs, in document order, from ENABLED sets only.
    /// Derived from the `styles/resources.json` row by the same forgiving read
    /// as the tokens above; a project with no such row (most of them) composes
    /// exactly as it did before this field existed.
    pub resources: Vec<(bool, ResourceLink)>,
    /// The `:root{--font-sans:…}` rule an enabled font set's family asks for
    /// (see [`font_rule_from`]), empty when no enabled set names a family.
    pub font_rule: String,
    /// The `@theme inline` bridge for this project's effective tokens; the composer feeds it to Tailwind.
    pub tokens_bridge: String,
    /// #619: the declared themes, light first, for the canvas switcher.
    pub themes: Vec<ThemeInfo>,
}

/// #1061: app folders that would shadow the sandbox's own paths
/// (`/s/{token}/preview/...`, `/s/{token}/f/...`).
pub const RESERVED_APPS: &[&str] = &["preview", "f"];

/// A page or app name: lowercase letters, digits, `-` and `_`, starting with a
/// letter or digit. The same rule the path validator applies to file names.
fn is_segment(s: &str) -> bool {
    let lower_or_digit = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    s.chars().next().is_some_and(lower_or_digit) && s.chars().all(|c| lower_or_digit(c) || c == '-' || c == '_')
}

/// An app folder name: a segment that isn't reserved.
pub fn is_app_name(s: &str) -> bool {
    is_segment(s) && !RESERVED_APPS.contains(&s)
}

/// The route a page file serves.
///
/// - `pages/index.html` → `/`, `pages/<stem>.html` → `/<stem>` (the default app);
/// - #1061, one app level: `pages/<app>/index.html` → `/<app>/` (the app's
///   home; the trailing slash keeps it apart from a page named `<app>`) and
///   `pages/<app>/<stem>.html` → `/<app>/<stem>`.
pub fn route_for_page(path: &str) -> Option<String> {
    let rest = path.strip_prefix("pages/")?.strip_suffix(".html")?;
    match rest.split_once('/') {
        None => {
            if !is_segment(rest) {
                return None;
            }
            Some(if rest == "index" { "/".to_string() } else { format!("/{rest}") })
        }
        Some((app, stem)) => {
            if !is_app_name(app) || !is_segment(stem) {
                return None;
            }
            Some(if stem == "index" { format!("/{app}/") } else { format!("/{app}/{stem}") })
        }
    }
}

/// Inverse of [`route_for_page`] for lookups by route. `/x/` is app `x`'s
/// home; `/x/y/` is read as `/x/y` (only an app home keeps its slash).
pub fn page_path_for_route(route: &str) -> Option<String> {
    let route = route.trim();
    if route.is_empty() || route == "/" {
        return Some("pages/index.html".to_string());
    }
    let body = route.strip_prefix('/')?;
    let (body, slash) = match body.strip_suffix('/') {
        Some(b) => (b, true),
        None => (body, false),
    };
    match body.split_once('/') {
        None if slash => is_app_name(body).then(|| format!("pages/{body}/index.html")),
        None => is_segment(body).then(|| format!("pages/{body}.html")),
        Some((app, stem)) => (is_app_name(app) && is_segment(stem) && !stem.contains('/'))
            .then(|| format!("pages/{app}/{stem}.html")),
    }
}

/// The app a route belongs to: `None` for the default app's pages.
pub fn app_of_route(route: &str) -> Option<String> {
    let body = route.strip_prefix('/')?;
    let (app, _) = body.split_once('/')?;
    is_app_name(app).then(|| app.to_string())
}

/// A route in its one stored spelling (`/x/y/` → `/x/y`, `/x/` stays an app
/// home), or `None` when it names no page.
pub fn canonical_route(route: &str) -> Option<String> {
    route_for_page(&page_path_for_route(route)?)
}

fn title_for(stem: &str) -> String {
    let mut out = String::new();
    for (i, word) in stem.split(['-', '_']).filter(|w| !w.is_empty()).enumerate() {
        if i > 0 {
            out.push(' ');
        }
        let mut chars = word.chars();
        if let Some(first) = chars.next() {
            out.extend(first.to_uppercase());
            out.push_str(chars.as_str());
        }
    }
    if out.is_empty() {
        stem.to_string()
    } else {
        out
    }
}

/// Best-effort parse of `static get observedAttributes() { return ['a','b']; }`.
fn observed_attributes(js: &str) -> Vec<String> {
    let marker = "observedAttributes";
    let Some(pos) = js.find(marker) else {
        return Vec::new();
    };
    let after = &js[pos + marker.len()..];
    // Take up to the closing brace of the getter body.
    let Some(body_end) = after.find('}') else {
        return Vec::new();
    };
    let body = &after[..body_end];
    body.split(|c| c == '\'' || c == '"')
        .skip(1)
        .step_by(2)
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .map(str::to_string)
        .collect()
}

/// Count occurrences of `<name` followed by whitespace/`>`/`/` in all page
/// fragments. Returns `(routes_using, total_occurrences)` sorted by route.
fn usage_of(name: &str, pages: &[(String, String)]) -> (Vec<String>, usize) {
    let mut routes = Vec::new();
    let mut count = 0usize;
    let needle_open = format!("<{name}");
    for (route, content) in pages {
        let mut hits = 0usize;
        let mut scan = 0usize;
        while let Some(rel) = content[scan..].find(&needle_open) {
            let abs = scan + rel;
            let after = content[abs + needle_open.len()..]
                .chars()
                .next();
            if matches!(after, Some(c) if c.is_whitespace() || c == '>' || c == '/') {
                hits += 1;
            }
            scan = abs + needle_open.len();
        }
        if hits > 0 {
            routes.push(route.clone());
            count += hits;
        }
    }
    routes.sort();
    (routes, count)
}

/// Build the manifest from the project's current rows. `revision` should be
/// the max file version seen (or any monotonic counter the caller keeps).
pub fn build(project_id: i64, files: &[DesignFile], revision: i64) -> DesignManifest {
    let mut pages: Vec<(String, String)> = Vec::new(); // (route, content)
    let mut routes: Vec<RouteEntry> = Vec::new();
    let mut component_rows: Vec<(String, String, i64)> = Vec::new(); // (name, content, version)

    for f in files {
        match f.kind {
            DesignFileKind::Page => {
                if let Some(route) = route_for_page(&f.path) {
                    pages.push((route.clone(), f.content.clone()));
                    let stem = f
                        .path
                        .strip_prefix("pages/")
                        .and_then(|p| p.strip_suffix(".html"))
                        .unwrap_or("page");
                    // An app's own page is titled by its last segment; its home
                    // by the app's name ("admin/index" → "Admin").
                    let titled = match stem.split_once('/') {
                        Some((app, "index")) => app,
                        Some((_, page)) => page,
                        None => stem,
                    };
                    routes.push(RouteEntry {
                        app: app_of_route(&route),
                        path: route,
                        file: f.path.clone(),
                        title: title_for(titled),
                        version: f.version,
                    });
                }
            }
            DesignFileKind::Component => {
                let name = f.path.strip_prefix("components/").and_then(|p| p.strip_suffix(".js"));
                if let Some(name) = name {
                    component_rows.push((name.to_string(), f.content.clone(), f.version));
                }
            }
            _ => {}
        }
    }

    routes.sort_by(|a, b| a.path.cmp(&b.path));

    let components: Vec<ComponentEntry> = component_rows
        .iter()
        .map(|(name, js, version)| {
            let (used_on, usage_count) = usage_of(name, &pages);
            ComponentEntry {
                name: name.clone(),
                file: format!("components/{name}.js"),
                attrs: observed_attributes(js),
                used_on,
                usage_count,
                version: *version,
            }
        })
        .collect();

    // Tokens: prefer the tokens.json source of truth (Task 1's TokensDoc),
    // grouped by its own categories using the SAME name convention the
    // json<->css codec uses (`category_to_var_name`), so a bare color like
    // `--accent` lands in "colors" instead of being misclassified. Stored
    // tokens are the json row, else the legacy `styles/tokens.css` row
    // imported; the built-in shadcn defaults fill every gap (an unparseable
    // json row falls through rather than panicking the manifest builder).
    let project_doc = crate::tokens::project_tokens_doc(files);
    let effective = crate::defaults::effective_tokens(&project_doc);
    let tokens = token_groups_from_doc(&effective);
    let tokens_bridge = crate::tokens::theme_bridge(&effective);

    let themes = theme_infos(&effective);

    let resources = resources_from(files);
    let font_rule = font_rule_from(files, &effective);

    // The tokens row the document is actually read from wins, mirroring
    // `tokens::project_tokens_doc`'s precedence: a max across both would let a
    // legacy file's higher version mask an edit to the real source.
    let version_of = |path: &str| files.iter().find(|f| f.path == path).map(|f| f.version).unwrap_or(0);
    let tokens_version = {
        let json = version_of("styles/tokens.json");
        if json > 0 { json } else { version_of("styles/tokens.css") }
    };
    let resources_version = version_of(crate::resources::RESOURCES_PATH);

    DesignManifest {
        project: project_id,
        routes,
        components,
        tokens,
        revision,
        tokens_version,
        resources_version,
        resources,
        font_rule,
        tokens_bridge,
        themes,
    }
}

/// The project's enabled resource links, in document order — [`build`]'s
/// `resources` field on its own.
///
/// Split out for callers that need only this: `build` also scans every page
/// fragment once per registered component (`usage_of`), parses the token
/// document and sorts the routes, none of which the link list depends on. The
/// exported `page.html` is such a caller — it needs the links and nothing else —
/// and it is what made the cost worth naming.
///
/// Absent, unparseable, or invalid: no links, page composes normally. The read
/// path is forgiving by design — a bad resource document must never stop a page
/// from rendering, because the page is the thing being worked on.
///
/// `validate` runs BEFORE `enabled_links`, and that order is the security
/// property, not a formality: it is why `composer::resources_tags` can ESCAPE
/// its values instead of FILTERING them. A document carrying a refused url —
/// `javascript:`, a bare path, a scheme-relative `//host` — contributes no links
/// at all, so the composer never holds one.
///
/// This is the ONE implementation of that read. `build` calls it rather than
/// repeating it, so the two cannot drift; a caller that re-derived the links
/// itself would be a second place for the validate-before-emit order to be lost.
pub fn resources_from(files: &[DesignFile]) -> Vec<(bool, ResourceLink)> {
    files
        .iter()
        .find(|f| f.path == resources::RESOURCES_PATH)
        .and_then(|f| resources::parse(&f.content).ok())
        .and_then(|d| resources::validate(d).ok())
        .map(|d| resources::enabled_links(&d).into_iter().map(|(s, l)| (s, l.clone())).collect())
        .unwrap_or_default()
}

/// The rule that makes the first enabled font set's family the pages' default
/// `--font-sans`, behind which the effective token value stays as the fallback.
/// Empty when no enabled set names a family (or the document is absent or
/// refused — the same forgiving read as [`resources_from`]).
///
/// The ONE implementation: the sandbox document (via [`build`]) and the
/// exported `page.html` both call it, so the download cannot drift from the
/// artboard.
pub fn font_rule_from(files: &[DesignFile], effective: &TokensDoc) -> String {
    let Some(doc) = files
        .iter()
        .find(|f| f.path == resources::RESOURCES_PATH)
        .and_then(|f| resources::parse(&f.content).ok())
        .and_then(|d| resources::validate(d).ok())
    else {
        return String::new();
    };
    let Some(family) = resources::enabled_font_family(&doc) else {
        return String::new();
    };
    let fallback = effective
        .categories
        .get("typography")
        .and_then(|t| t.get("font-sans"))
        .map(|v| v.resolve("light"));
    resources::font_sans_rule(&family, fallback)
}

/// Build [`TokenGroup`]s straight from a [`TokensDoc`] (the tokens.json
/// path). Each JSON category becomes one group (its categories ARE the
/// groups — no re-derivation of a naming convention), and each entry's
/// `--var` name is derived via the shared [`category_to_var_name`], the same
/// function the served CSS is generated with, so group membership and var
/// names never drift from what `styles/tokens.css` actually contains.
fn token_groups_from_doc(doc: &TokensDoc) -> Vec<TokenGroup> {
    doc.categories
        .iter()
        .map(|(category, entries)| {
            let mut variables = Vec::new();
            let mut variables_dark = Vec::new();
            for (key, value) in entries.iter() {
                let var_name = category_to_var_name(category, key);
                variables.push((var_name.clone(), value.light.clone()));
                if let Some(dark) = value.themes.get("dark") {
                    variables_dark.push((var_name, dark.clone()));
                }
            }
            TokenGroup {
                name: category.clone(),
                variables,
                variables_dark,
            }
        })
        .collect()
}

/// Convenience: manifest as the JSON value handlers return.
pub fn to_json(manifest: &DesignManifest) -> Value {
    serde_json::to_value(manifest).unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {

    // #1061: one app level, round-tripping both ways.
    #[test]
    fn app_pages_map_to_routes_and_back() {
        let cases = [
            ("pages/index.html", "/"),
            ("pages/pricing.html", "/pricing"),
            ("pages/admin/index.html", "/admin/"),
            ("pages/admin/users.html", "/admin/users"),
        ];
        for (path, route) in cases {
            assert_eq!(route_for_page(path).as_deref(), Some(route), "{path}");
            assert_eq!(page_path_for_route(route).as_deref(), Some(path), "{route}");
        }
        assert_eq!(app_of_route("/admin/users").as_deref(), Some("admin"));
        assert_eq!(app_of_route("/admin/").as_deref(), Some("admin"));
        assert_eq!(app_of_route("/pricing"), None);
        assert_eq!(app_of_route("/"), None);
    }

    #[test]
    fn app_routes_refuse_depth_reserved_names_and_bad_chars() {
        assert_eq!(route_for_page("pages/a/b/c.html"), None, "one app level only");
        assert_eq!(route_for_page("pages/preview/x.html"), None, "reserved");
        assert_eq!(route_for_page("pages/f/index.html"), None, "reserved");
        assert_eq!(page_path_for_route("/a/b/c"), None);
        assert_eq!(page_path_for_route("/preview/"), None);
        assert_eq!(page_path_for_route("/Admin/x y"), None);
        // A non-home trailing slash reads as the page; an app home keeps it.
        assert_eq!(canonical_route("/admin/users/").as_deref(), Some("/admin/users"));
        assert_eq!(canonical_route("/admin/").as_deref(), Some("/admin/"));
        assert_eq!(canonical_route("/pricing").as_deref(), Some("/pricing"));
    }

    use super::*;
    use crate::models::{CommentScope, CommentStatus, DesignComment};
    use umbral::orm::ForeignKey;

    /// The KEYS of a JSON object, sorted. The assertions below name all of them
    /// rather than a few, because the failure this guards is a key that is not
    /// the one the frontend declares: a subset check passes on exactly the
    /// misspelling it is meant to catch.
    fn keys(value: &Value) -> Vec<&str> {
        let mut out: Vec<&str> =
            value.as_object().expect("expected a JSON object").keys().map(String::as_str).collect();
        out.sort_unstable();
        out
    }

    fn token_file(path: &str, content: &str) -> DesignFile {
        DesignFile {
            id: 0,
            project: ForeignKey::new(1),
            kind: DesignFileKind::Token,
            path: path.to_string(),
            content: content.to_string(),
            version: 1,
            updated_by: "test".to_string(),
            created_at: None,
            updated_at: None,
            deleted_at: None,
        }
    }

    fn resource_file(content: &str) -> DesignFile {
        DesignFile {
            id: 0,
            project: ForeignKey::new(1),
            kind: DesignFileKind::Token,
            path: resources::RESOURCES_PATH.to_string(),
            content: content.to_string(),
            version: 1,
            updated_by: "test".to_string(),
            created_at: None,
            updated_at: None,
            deleted_at: None,
        }
    }

    fn page_file(path: &str) -> DesignFile {
        DesignFile {
            kind: DesignFileKind::Page,
            path: path.to_string(),
            content: "<main>x</main>".to_string(),
            ..resource_file("")
        }
    }

    #[test]
    fn an_enabled_font_set_sets_font_sans_over_the_token() {
        let doc = r#"{"version":1,"sets":[
            {"id":"i","name":"Inter","enabled":false,"fontFamily":"Inter","links":[]},
            {"id":"p","name":"Poppins","enabled":true,"fontFamily":"Poppins","links":[]}
        ]}"#;
        let tokens = r#"{"version":1,"categories":{"typography":{"font-sans":{"light":"Inter, system-ui, sans-serif"}}}}"#;
        let files = vec![page_file("pages/index.html"), token_file("styles/tokens.json", tokens), resource_file(doc)];
        let m = build(1, &files, 0);
        assert_eq!(m.font_rule, ":root{--font-sans:\"Poppins\", Inter, system-ui, sans-serif;}");
    }

    #[test]
    fn no_family_on_any_enabled_set_means_no_font_rule() {
        let doc = r#"{"version":1,"sets":[{"id":"i","name":"Inter","enabled":false,"fontFamily":"Inter","links":[]}]}"#;
        let m = build(1, &[page_file("pages/index.html"), resource_file(doc)], 0);
        assert_eq!(m.font_rule, "");
    }

    #[test]
    fn enabled_sets_reach_the_manifest_and_disabled_ones_do_not() {
        let doc = r#"{"version":1,"sets":[
            {"id":"on","name":"On","enabled":true,
             "links":[{"rel":"preconnect","href":"https://fonts.googleapis.com"},
                      {"rel":"stylesheet","href":"https://fonts.googleapis.com/css2?family=Inter&display=swap"}]},
            {"id":"off","name":"Off","enabled":false,
             "links":[{"rel":"stylesheet","href":"https://example.com/off.css"}]}
        ]}"#;
        let files = vec![page_file("pages/index.html"), resource_file(doc)];
        let m = build(1, &files, 0);
        let hrefs: Vec<_> = m.resources.iter().map(|(_, l)| l.href.as_deref()).collect();
        assert_eq!(m.resources.len(), 2, "only the enabled set contributes: {hrefs:?}");
        assert!(m.resources.iter().all(|(is_script, _)| !*is_script));
        assert!(hrefs.contains(&Some("https://fonts.googleapis.com")), "{hrefs:?}");
        assert!(
            !hrefs.contains(&Some("https://example.com/off.css")),
            "a disabled set must not contribute: {hrefs:?}"
        );
    }

    #[test]
    fn a_document_with_a_dangerous_scheme_contributes_nothing() {
        // The end-to-end half of the scheme rule: `validate` refuses the whole
        // document, the forgiving read collapses it to no links, and the emitter
        // therefore has nothing dangerous to escape.
        let doc = r#"{"version":1,"sets":[{"id":"a","name":"A","enabled":true,
            "links":[{"rel":"stylesheet","href":"javascript:alert(1)"}]}]}"#;
        let m = build(1, &[page_file("pages/index.html"), resource_file(doc)], 0);
        assert!(m.resources.is_empty(), "a refused document yields no links");
    }

    #[test]
    fn an_absent_or_unparseable_resource_row_contributes_nothing() {
        for doc in [None, Some("{ not json")] {
            let mut files = vec![page_file("pages/index.html")];
            if let Some(c) = doc {
                files.push(resource_file(c));
            }
            let m = build(1, &files, 0);
            assert!(m.resources.is_empty(), "forgiving read: {doc:?}");
        }
    }

    #[test]
    fn tokens_json_row_yields_grouped_light_and_dark_values() {
        let json = serde_json::json!({
            "version": 1,
            "categories": {
                "colors": { "accent": { "light": "#6366f1", "dark": "#818cf8" } },
                "radius": { "md": { "light": "8px" } }
            }
        })
        .to_string();

        let files = vec![token_file("styles/tokens.json", &json)];
        let manifest = build(1, &files, 1);

        let colors = manifest
            .tokens
            .iter()
            .find(|g| g.name == "colors")
            .expect("colors group present (bare --accent must be grouped as a color, not 'other')");
        assert!(
            colors
                .variables
                .contains(&("--accent".to_string(), "#6366f1".to_string())),
            "expected --accent light value in colors group, got {:?}",
            colors.variables
        );
        assert!(
            colors
                .variables_dark
                .contains(&("--accent".to_string(), "#818cf8".to_string())),
            "expected --accent dark override in colors group, got {:?}",
            colors.variables_dark
        );

        let radius = manifest
            .tokens
            .iter()
            .find(|g| g.name == "radius")
            .expect("radius group present");
        assert!(
            radius
                .variables
                .contains(&("--radius-md".to_string(), "8px".to_string()))
        );
        assert!(
            radius.variables_dark.is_empty(),
            "radius/md has no dark override, so variables_dark must stay empty"
        );
    }

    #[test]
    fn legacy_css_fallback_used_when_no_json_row() {
        let css = "@theme {\n  --accent: #6366f1;\n  --radius-md: 8px;\n}\n:root {\n  --accent: #6366f1;\n  --radius-md: 8px;\n}\n";
        let files = vec![token_file("styles/tokens.css", css)];
        let manifest = build(1, &files, 1);

        assert!(
            !manifest.tokens.is_empty(),
            "legacy CSS fallback should still produce token groups when no tokens.json row exists"
        );
        let has_radius_md = manifest
            .tokens
            .iter()
            .any(|g| g.variables.iter().any(|(n, v)| n == "--radius-md" && v == "8px"));
        assert!(has_radius_md, "legacy fallback should still find --radius-md");
    }

    #[test]
    fn json_row_takes_priority_over_a_legacy_css_row() {
        let json = serde_json::json!({
            "version": 1,
            "categories": {
                "colors": { "accent": { "light": "#000000" } }
            }
        })
        .to_string();
        let css = "@theme {\n  --accent: #ffffff;\n}\n:root {\n  --accent: #ffffff;\n}\n";

        let files = vec![
            token_file("styles/tokens.css", css),
            token_file("styles/tokens.json", &json),
        ];
        let manifest = build(1, &files, 1);

        let colors = manifest.tokens.iter().find(|g| g.name == "colors").expect("colors group");
        assert!(
            colors
                .variables
                .contains(&("--accent".to_string(), "#000000".to_string())),
            "tokens.json must win over legacy tokens.css when both rows exist"
        );
    }

    /// The serialised KEY NAMES of the shapes `v2_fe/src/lib/design-api.ts`
    /// mirrors by hand, asserted against the JSON the server actually emits:
    /// `DesignManifest` (with `RouteEntry`, `ComponentEntry`, `TokenGroup` and
    /// its `resources` tuples), `ResourceLink` and the stored
    /// `ResourcesDoc`/`ResourceSet` document, `views::FileSummary`,
    /// `DesignComment`, and the `DesignFile` row.
    ///
    /// SHAPE BY SHAPE, and not "every shape", because the claim is the thing
    /// that decays. That file enumerates its own mirrors (`design-api.ts:37-53`)
    /// and it lists more than the list above: `ValidationError` is not here (its
    /// keys are read by the existing rejection tests) and neither is
    /// `LayoutDoc`/`LayoutGroup` (the layout endpoint's tests pin it with a
    /// `contains`). Naming the two keeps a reader from reading a shorter list as
    /// full coverage — and the shape this test originally omitted was
    /// `DesignComment`, which is the one whose `page_path`/`pagePath` mismatch
    /// started this whole class. Adding a shape is one `assert_eq!` and a
    /// fixture.
    ///
    /// Nothing else checks the wire against the type. `tsc` pins a reader
    /// against the TYPE, never the type against the WIRE, so a key spelled
    /// differently on this side is `undefined` at runtime with no error
    /// anywhere — which is how `variables_dark` sat here promising a value under
    /// a name the frontend never receives. A field's own name does not decide
    /// its key: the CONTAINER's `#[serde(rename_all)]` does, and reading the
    /// field while missing the container is the mistake this pins.
    ///
    /// The exclusion, stated precisely, because the loose version of it would
    /// read as "everything under a `json!` is out of reach": what is excluded is
    /// the keys TYPED INTO a literal — `views::put_file`'s `affected_routes`,
    /// `conflict_response`'s `current_version`. There is no Rust type behind
    /// those, so no assertion on this side can see a rename; `design-api.ts`
    /// records that they rest on the Rust source alone. A literal that EMBEDS a
    /// struct is a different case and is NOT excluded: `put_file`'s
    /// `"file": row` is a `DesignFile` and `rejection_response`'s
    /// `"errors": verdict.errors` is a `Vec<ValidationError>`, both
    /// struct-decided, both emitted by the server.
    #[test]
    fn the_mirrored_shapes_serialise_under_the_key_names_the_frontend_declares() {
        let json = serde_json::json!({
            "version": 1,
            "categories": {
                "colors": { "accent": { "light": "#6366f1", "dark": "#818cf8" } }
            }
        })
        .to_string();
        let resources_doc = r#"{"version":1,"sets":[{"id":"a","name":"A","enabled":true,
            "links":[{"rel":"preconnect","href":"https://fonts.googleapis.com"}]}]}"#
            .to_string();
        let component = DesignFile {
            kind: DesignFileKind::Component,
            path: "components/app-header.js".to_string(),
            content: "<app-header></app-header>".to_string(),
            ..resource_file("")
        };
        let files = vec![
            page_file("pages/index.html"),
            token_file("styles/tokens.json", &json),
            resource_file(&resources_doc),
            component,
        ];
        let m = to_json(&build(1, &files, 1));

        // `DesignManifest` (`rename_all = "camelCase"`, all single-word keys —
        // except #665's two-word `tokensVersion`/`resourcesVersion`, which are
        // exactly why the container's rename is read and not the field's).
        assert_eq!(keys(&m), ["components", "fontRule", "project", "resources", "resourcesVersion", "revision", "routes", "themes", "tokens", "tokensBridge", "tokensVersion"]);

        // `RouteEntry` — NO `rename_all`, and still right only because none of
        // its keys has a second word. Add one and the two spellings part company.
        assert_eq!(keys(&m["routes"][0]), ["app", "file", "path", "title", "version"]);

        // `ComponentEntry` — camelCase: this is where `usedOn`/`usageCount` come
        // from, and `phase1_storage_composer.rs` reads the SAME two off a served
        // response, so the pair is pinned end to end.
        assert_eq!(keys(&m["components"][0]), ["attrs", "file", "name", "usageCount", "usedOn", "version"]);

        // `TokenGroup` — camelCase, and `variablesDark` is why this test exists:
        // the Rust field is `variables_dark` and it carries no `rename_all` of
        // its own, so the container is the whole of the answer. A group with a
        // dark override also proves the field is not omitted when it has one.
        assert_eq!(keys(&m["tokens"][0]), ["name", "variables", "variablesDark"]);

        // `DesignManifest.resources` is a `Vec<(bool, ResourceLink)>`: a tuple
        // serialises as an ARRAY, so each entry is `[isScript, link]` and never
        // an object with `0`/`1` keys. `ResourceLink` carries NO
        // `skip_serializing_if`, so all six keys are present even here, where
        // four of them are null/false.
        let entry = &m["resources"][0];
        assert!(entry.is_array(), "a tuple is a JSON array: {entry}");
        assert_eq!(entry[0], Value::Bool(false));
        assert_eq!(
            keys(&entry[1]),
            ["crossorigin", "href", "isAsync", "isScript", "rel", "script"]
        );

        // The stored resources document itself (`ResourcesDoc`/`ResourceSet`),
        // which the editor round-trips through `v2_fe/src/lib/resources.ts` —
        // same container attribute, same class of mistake, no manifest needed.
        let doc = serde_json::to_value(resources::parse(&resources_doc).unwrap()).unwrap();
        assert_eq!(keys(&doc), ["sets", "version"]);
        assert_eq!(keys(&doc["sets"][0]), ["enabled", "fontFamily", "id", "links", "name"]);

        // `views::FileSummary` — a hand-written view struct with NO rename, so
        // its keys are the column names it chose. `updated_by`/`updated_at` are
        // the snake_case pair `design-api.ts`'s `DesignFileSummary` declares.
        let summary = crate::views::FileSummary {
            path: "pages/index.html".to_string(),
            kind: DesignFileKind::Page,
            version: 1,
            updated_by: "test".to_string(),
            updated_at: None,
            bytes: 4,
        };
        assert_eq!(
            keys(&serde_json::to_value(&summary).unwrap()),
            ["bytes", "kind", "path", "updated_at", "updated_by", "version"]
        );

        // `DesignFile` — the ORM row itself, served on its own by `get_file`
        // and embedded as `"file": row` in every accepted write
        // (`views::put_file`). `design-api.ts`'s `DesignFileRow` mirrors it, and
        // `updated_by` is the second snake_case pair this test pins. Ten keys,
        // no `rename_all`: every one of them is the field as written —
        // `deleted_at` (#501, the page trash) is always null on a live row.
        assert_eq!(
            keys(&serde_json::to_value(&files[0]).unwrap()),
            [
                "content", "created_at", "deleted_at", "id", "kind", "path", "project",
                "updated_at", "updated_by", "version"
            ]
        );

        // `DesignComment` — the row `views.rs`'s comment handlers serialise
        // whole (list, create, update), and the shape this class STARTED with:
        // `design-api.ts`'s own note records that the inspector read `pagePath`
        // while the endpoint sent `page_path`. Eighteen keys (#1123 added `sent_to_agent`), no `rename_all`,
        // so the wire is the column names. Only `resolution_note` is pinned
        // anywhere else on the wire (`phase3_agent_surface.rs`), and
        // `design-comments.test.ts` pins the CLIENT helpers against the wire
        // they read — hand-typed JSON through the real `readJson` — so what is
        // left to this test is the SERVER's side of the same shape. That is the
        // gap it closes.
        let comment = DesignComment {
            id: 1,
            project: ForeignKey::new(1),
            page_path: "/settings".to_string(),
            component_name: None,
            element_path: "app-header > div:nth-child(2)".to_string(),
            src_ref: None,
            viewport: "iphone-16-pro".to_string(),
            rect: r#"{"x":0,"y":0,"w":1,"h":1}"#.to_string(),
            snippet: "<div></div>".to_string(),
            body: "make it blue".to_string(),
            scope: CommentScope::Instance,
            status: CommentStatus::Open,
            thread_id: None,
            author: "operator".to_string(),
            resolution_note: None,
            orphaned: false,
            sent_to_agent: None,
            created_at: None,
            resolved_by_label: None,
            resolved_at: None,
            task: None,
        };
        assert_eq!(
            keys(&serde_json::to_value(&comment).unwrap()),
            [
                "author", "body", "component_name", "created_at", "element_path", "id",
                "orphaned", "page_path", "project", "rect", "resolution_note",
                // #5955: the resolution and the comment's task.
                "resolved_at", "resolved_by_label", "scope",
                "sent_to_agent", "snippet", "src_ref", "status", "task", "thread_id", "viewport"
            ]
        );
    }
}
