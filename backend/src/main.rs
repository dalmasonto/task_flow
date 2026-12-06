//! backend — application entrypoint.
//!
//! This `main.rs` reads like a table of contents: the App builder lists
//! every model, plugin, and route, and the per-concern submodules below
//! own the detail. As the project grows you slot new handlers into
//! `views/`, new seed steps into `seed/`, and new dashboard widgets into
//! `widgets/` — `main.rs` stays a thin wiring layer.
//!
//!   src/
//!     main.rs      — App builder + route table + boot helpers (this file)
//!     views/       — HTTP handlers, one file per resource grouping
//!     seed/        — first-run data, `seed::all()` pins dependency order
//!     widgets/     — admin dashboard widgets, one file per kind
//!     ../plugins/  — local app plugins (`umbral startapp <name>`)
//!
//! Run with:
//!   cargo run -- migrate   # apply pending migrations (run once after checkout)
//!   cargo run -- serve     # boot the HTTP server
//!
//! Other management commands:
//!   cargo run -- makemigrations
//!   cargo run -- showmigrations
//!   cargo run -- createsuperuser

// --- Per-concern modules (the table of contents) ---------------------------
mod media_access;
mod realtime;
mod realtime_auth;
mod seed;
mod validation;
mod views;
mod widgets;

use std::sync::Arc;

/// The app-wide request timeout: above the slowest design render budget
/// (`theme:"all"` screenshots, 150 s) with headroom for the reply.
const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);
use taskflow_agents::TaskflowAgentsPlugin;
use taskflow_design::TaskflowDesignPlugin;
use taskflow_db::TaskflowDbPlugin;
use taskflow_github::TaskflowGithubPlugin;
use taskflow_toolbox::TaskflowToolboxPlugin;
use taskflow_decisions::TaskflowDecisionsPlugin;
use taskflow_usage::TaskflowUsagePlugin;
use taskflow_inbox::TaskflowInboxPlugin;
use taskflow_daily::TaskflowDailyPlugin;
use taskflow_orgs::TaskflowOrgsPlugin;
use taskflow_projects::TaskflowProjectsPlugin;
use taskflow_tasks::TaskflowTasksPlugin;
use umbral::prelude::*;
use umbral::web::SlashRedirect;
use umbral_admin::AdminPlugin;
use umbral_auth::{
    AuthPlugin, AuthUser, BearerAuthentication, SessionAuthentication, login_required_html,
};
use umbral_oauth::OAuthPlugin;
use umbral_oauth::providers::GitHubProvider;
use umbral_openapi::OpenApiPlugin;
use umbral_playground::PlaygroundPlugin;
use umbral_rest::{
    ChainAuthentication, IsAuthenticated, PageNumberPagination, RestPlugin,
    UserRateThrottle,
};
use umbral_security::{SecurityConfig, SecurityPlugin};
use umbral_sessions::SessionsPlugin;
use umbral_storage::StoragePlugin;

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/// A blog post. `author` is a FK to the built-in `AuthUser` model — the
/// migration engine emits `REFERENCES "auth_user"("id")` automatically.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, sqlx::FromRow, Model)]
pub struct Post {
    pub id: i64,
    pub title: String,
    pub body: String,
    pub published: bool,
    pub author: ForeignKey<AuthUser>,
    pub created_at: Option<chrono::DateTime<chrono::Utc>>,
}

// ---------------------------------------------------------------------------
// App wiring
// ---------------------------------------------------------------------------

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Observability: structured logging + (under the `otel` feature on
    // `umbral-logs`) OpenTelemetry OTLP trace export. Reads RUST_LOG,
    // UMBRAL_LOG_FORMAT=json, OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_SERVICE_NAME.
    // Keep the guard alive for the whole program: it flushes the OTLP
    // exporter on drop so trailing spans aren't lost at exit.
    let _obs = umbral_logs::observability::init(umbral_logs::ObservabilityConfig::from_env());

    let settings = Settings::from_env()?;
    let pool = umbral::db::connect(&settings.database_url).await?;

    // Declared-length enforcement. `#[umbral(string, max_length = N)]` emits a
    // `varchar(N)` column, but the ORM validates nothing against it — so an
    // over-long value reaches Postgres, raises SQLSTATE 22001, and surfaces as
    // an opaque 500 instead of a 400 naming the field. Registering a cleaner is
    // the app-side stopgap; see `src/validation.rs` for the full story and for
    // the upstream gap this is waiting on. Must run before the app serves.
    validation::install();

    // #619: the framework's default request timeout is 30 s, global (one
    // `TimeoutLayer` for the whole app, answering 408), with no per-route
    // override. design_screenshot's `theme:"all"` budgets 150 s
    // (`screenshots::ALL_BUDGET_MS`), `both` ~40 s and design_compare ~55 s, so
    // at 30 s they were cut off mid-render. Raised app-wide; see gaps6 for the
    // per-route override this waits on.
    let mut builder = App::builder().request_timeout(Some(REQUEST_TIMEOUT));

    // Cross-origin FE: in production the SPA is served from a different
    // origin (taskflow.supercodehive.com:10003) than this API
    // (api.taskflow.supercodehive.com:10002) — ports exposed directly, no
    // reverse proxy — so browsers preflight API calls. Comma-separated
    // origins; unset (local dev via the Vite proxy) adds no CORS layer at
    // all, which keeps same-origin dev behavior byte-identical.
    if let Ok(origins) = std::env::var("TASKFLOW_CORS_ALLOWED_ORIGINS") {
        let cfg = origins
            .split(',')
            .map(str::trim)
            .filter(|o| !o.is_empty())
            .fold(
                // strict() already allows the methods + Content-Type/
                // Authorization headers the API needs; credentials on because
                // the FE fetches with `credentials: "include"`.
                umbral::cors::CorsConfig::strict().allow_credentials(true),
                |cfg, origin| cfg.allow_origin(origin),
            );
        builder = builder.cors(cfg);
    }

    let app = builder
        .settings(settings)
        .database("default", pool)
        // #41: let the realtime SSE authenticate with the bearer token via
        // `?access_token=` (EventSource cannot send an Authorization header), so
        // a stale session cookie after a restart no longer 403s the live feed.
        .middleware(realtime_auth::RealtimeQueryTokenAuth)
        // #1114: validate signup shape and name duplicates in front of
        // umbral-auth's register (which accepts both); see signup_validation.rs.
        .middleware(backend::signup_validation::SignupValidation)
        // --- Models ----------------------------------------------------------
        // AuthUser and Session are contributed by their plugins below.
        // List your own models here.
        .model::<Post>()
        // --- Plugins ---------------------------------------------------------
        // Auth: user table, password hashing, createsuperuser command.
        .plugin(AuthPlugin::<AuthUser>::default().with_default_routes())
        // #1101: people's bearer tokens expire (idle 14 d, absolute 30 d) and a
        // password change drops the user's other tokens; see token_lifetime.rs.
        .plugin(backend::token_lifetime::TokenLifetimePlugin)
        // #1134: "where you're logged in" (me/sessions) + per-token user agents.
        .plugin(backend::account_sessions::AccountSessionsPlugin)
        // Sessions: session table + cookie middleware.
        .plugin(SessionsPlugin::default())
        // TaskFlow domain plugins: project workspaces, project-based tasks, and
        // agent collaboration primitives. Each crate owns its models/routes.
        .plugin(TaskflowProjectsPlugin::default())
        .plugin(TaskflowTasksPlugin::default())
        .plugin(TaskflowAgentsPlugin::default())
        // Design Surface: agent-editable UI canvas per project. Chrome-facing
        // JSON at /api/design/{project}/..., the origin-isolated sandbox frame
        // at /s/{token}/... (HMAC read token, no cookies).
        .plugin(TaskflowDesignPlugin::default())
        .plugin(TaskflowDbPlugin::default())
        // GitHub OAuth: social login + account-linking. Requires SessionsPlugin
        // (wired above) for the single-use `state` + PKCE. Providers load from
        // env (UMBRAL_OAUTH_GITHUB_CLIENT_ID/SECRET); absent env => no provider
        // registered, and the connect routes 404 until it is configured. Scope
        // is `repo` (issue create + comments), overriding the default identity
        // scopes.
        .plugin({
            // `redirect_base` is the origin the OAuth flow itself runs on: the
            // GitHub callback is `{base}/oauth/github/callback`, and `/connect`
            // + `/callback` MUST share it so the single-use state+PKCE cookie is
            // sent on the callback. In dev that's the Vite origin (:5173, which
            // proxies /oauth to this backend). In prod the SPA calls
            // `/oauth/github/connect` on the API origin (VITE_API_BASE_URL), so
            // set UMBRAL_OAUTH_REDIRECT_BASE to that API origin
            // (https://api.taskflow.supercodehive.com), and register the same
            // callback URL on the GitHub app.
            let base = std::env::var("UMBRAL_OAUTH_REDIRECT_BASE")
                .unwrap_or_else(|_| "http://localhost:5173".to_string());
            // The browser-facing SPA origin the flow returns to via `?next=`. In
            // dev the SPA and the OAuth routes share the Vite origin, so this is
            // `base`; in prod they are SPLIT origins (SPA on
            // https://taskflow.supercodehive.com, API/callback on
            // api.taskflow.supercodehive.com), so the `next` target is a
            // DIFFERENT host that must be allowlisted or every `next` is
            // rejected as an open-redirect. Set UMBRAL_OAUTH_RETURN_ORIGIN to
            // the SPA origin in prod.
            let return_origin = std::env::var("UMBRAL_OAUTH_RETURN_ORIGIN")
                .unwrap_or_else(|_| base.clone());
            let mut oauth = OAuthPlugin::new(base.clone())
                // After a connect, return to settings so the SPA shows "Connected".
                .login_redirect("/account/settings?github=connected")
                // Allow the callback origin's own paths as a `?next=` target.
                .allow_return(base.clone());
            // And the split SPA origin, when configured, as the real return home.
            if return_origin != base {
                oauth = oauth.allow_return(return_origin.clone());
            }
            if let Some(gh) = GitHubProvider::from_env() {
                oauth = oauth.provider(gh.scopes("repo"));
            }
            oauth
        })
        // TaskFlow GitHub linking: publish-as-issue + comment-as-actor. Reads
        // linked tokens from the OAuth SocialAccount model above.
        .plugin(TaskflowGithubPlugin::default())
        // #617: the project toolbox — shared memories and reusable scripts.
        // The plugin never runs anything; the guardrails it enforces are the
        // secret scan (a save carrying a credential is refused) and the
        // identifier redaction (IPs, emails, phones are replaced, and the save
        // reports what it replaced).
        .plugin(TaskflowToolboxPlugin::default())
        // #1094: decisions as first-class objects. Its tables are read-only
        // over auto-REST (rest.rs); every write goes through its own routes,
        // and only humans rule.
        .plugin(TaskflowDecisionsPlugin::default())
        // #1115: self-reported usage and cost. Read-only over auto-REST; agents
        // report counts only (no transcript content), the server prices them.
        .plugin(TaskflowUsagePlugin::default())
        // #1116: the inbox — prompts, decisions, questions and mentions that
        // need a person. Gathers existing rows; its read cursor is not on REST.
        .plugin(TaskflowInboxPlugin::default())
        // #1118: the daily update — drafted on a schedule (facts only, never
        // posted), improved by the drafting agent, posted by an owner/admin.
        .plugin(TaskflowDailyPlugin::default())
        // #1133: organisations (additive; org roles gate only /api/taskflow/orgs).
        .plugin(TaskflowOrgsPlugin)
        // Admin: auto CRUD UI at /admin/ for every registered model.
        // The dashboard mounts one builtin widget from `widgets/` so a
        // fresh admin isn't empty — add your own with `.dashboard_section`.
        .plugin(AdminPlugin::default().dashboard_section(widgets::cards::overview_section()))
        // REST: JSON CRUD + filtering at /api/<table>/.
        .plugin({
            let auth = ChainAuthentication::new(vec![
                Arc::new(SessionAuthentication::default()),
                Arc::new(BearerAuthentication::default()),
            ]);

            // Every project-scoped resource is restricted to the caller's
            // active-membership rows in `backend::rest` — a bare
            // `ResourceConfig::new` here would let any logged-in user list
            // EVERY project's data by id.
            let mut rest = RestPlugin::default()
                .authenticate(auth)
                .default_permission(IsAuthenticated)
                .default_throttle(UserRateThrottle::new("600/min"))
                // #56: every list endpoint pages, 25 at a time.
                //
                // The default is NoPagination, which ignores every client
                // parameter and returns up to MAX_LIST_ROWS (1000) rows — so the
                // UI could not ask for less, and opening a board fetched every
                // task, message and activity row in the project.
                //
                // Pagination is configured on the PLUGIN, not per resource, so
                // this necessarily applies to every list. The envelope gains
                // `count` (the true total), which is what lets a caller tell
                // "end of data" apart from "end of page" — without it a short
                // page is indistinguishable from the end, and silent truncation
                // is the failure mode this whole change has to avoid.
                .paginate(PageNumberPagination::new(25));
            // Deny by default: only the resources `backend::rest` configures are
            // served (see `with_exposed_resources` for what this closed).
            // #1140: the demo `Post` model is no longer served (it was
            // unscoped full CRUD for any logged-in user).
            rest = backend::rest::with_exposed_resources(rest);
            rest
        })
        .plugin(PlaygroundPlugin::new("taskflow"))
        // OpenAPI: Swagger UI at /openapi/ (override with
        // `.at("/api/docs")` if you prefer a different mount).
        .plugin(OpenApiPlugin::new())
        // Realtime: SSE/WS model-change notifications + project-room presence.
        // Frontend clients subscribe to `/realtime/client.js` and groups such
        // as `taskflow:projects`, `project:{id}:messages`, or
        // `project:{id}:presence` — one group per model, because the event name
        // carries the action, not the table. See `realtime.rs`.
        .plugin(realtime::plugin())
        // Static files: serves ./static at /static, which is where the compiled
        // Tailwind bundle lives. Use `{ static('css/app.css') }` in templates
        // rather than a hardcoded path — in production it resolves through the
        // hashed-asset manifest so you get cache-busting for free.
        //
        // The same plugin also gives you uploaded-file storage (local FS or S3)
        // when you add a FileField / ImageField: `.media("/media", "./media")`.
        .plugin({
            // Media backend: S3/MinIO in prod (when `UMBRAL_S3_BUCKET` is set),
            // local filesystem in dev. `static_files` stays local — static is
            // pushed to the `taskflow-static` bucket by `collectstatic --storage
            // s3` and browsers fetch it via `UMBRAL_STATIC_URL`, so the runtime
            // static route is unused in prod.
            let storage = StoragePlugin::new()
                .static_files("/static", "./static")
                // Every media GET is authorized before bytes move: channel
                // membership for message attachments, active project membership
                // for task attachments, superuser bypass, orphan keys denied
                // (src/media_access.rs). NOTE: this gate wraps ONLY the local
                // ServeDir route below — under S3 (`media_s3`) media is served
                // as short-TTL PRESIGNED URLs fetched straight from the bucket,
                // so the gate does not run; access there = private bucket +
                // presign TTL + the API only issuing URLs to authorized members.
                .media_access(|headers: axum::http::HeaderMap, key: String| async move {
                    media_access::media_access_allowed(&headers, &key).await
                });
            if std::env::var("UMBRAL_S3_BUCKET").is_ok() {
                // Prod: FileField URLs become presigned GETs against the
                // `default` (media) bucket built from `UMBRAL_S3_*`.
                match umbral_storage::S3Storage::from_env() {
                    Ok(s3) => storage.media_s3("/media", s3),
                    Err(e) => {
                        eprintln!("UMBRAL_S3_BUCKET is set but S3Storage::from_env failed: {e}");
                        std::process::exit(1);
                    }
                }
            } else {
                // Dev / no-S3: local filesystem media served at /media/<key>,
                // gated per request, 25 MiB cap.
                storage.media("/media", "./media")
            }
        })
        // Security (on by default): CSRF + clickjacking/HSTS hardening
        // headers across the app. `/api` is exempt so token-authenticated
        // JSON clients can POST without a browser form CSRF cookie.
        .plugin(SecurityPlugin::with_config(SecurityConfig {
            csrf_exempt_paths: vec!["/api".to_string()],
            ..Default::default()
        }))
        // --- Templates -------------------------------------------------------
        .templates_dir("templates")
        .not_found_template("404.html")
        .server_error_template("500.html")
        // Redirect /foo → /foo/  (append trailing slash).
        .slash_redirect(SlashRedirect::Append)
        // --- Routes ----------------------------------------------------------
        // The Routes builder records each (method, path) pair as you
        // declare it, so the dev-mode 404 panel surfaces them without
        // a parallel declaration list. Handlers live in `views/`; this
        // table is the URL conf — open `views/mod.rs` to see them all.
        // Per-route middleware (here, login_required_html on /dashboard)
        // goes through the explicit `.layered(method, path, mr)` form so
        // the layer attaches just to that handler — not all routes.
        .routes(
            Routes::new()
                // Public home page.
                .get("/", views::public::home)
                // API: list posts as JSON (no auth required — demo).
                .get("/api/posts", views::public::api_list_posts)
                // Dashboard: only reachable when logged in. The
                // login_required_html("/login") layer issues a 302 to
                // /login?next=/dashboard/ for anonymous visitors.
                .layered(
                    "GET",
                    "/dashboard",
                    get(views::public::dashboard).layer(login_required_html("/login")),
                ),
        )
        // `build_deferred`, not `build`: it wires everything (pools, model
        // registry, router, system checks) but leaves each plugin's `on_ready`
        // hook unfired. Those hooks seed content and backfill rows, so they must
        // not run during `migrate` — the command whose whole job is to create the
        // tables they write to. `dispatch` fires them once it has read argv.
        .build_deferred()?;

    // Booting NEVER writes schema. It used to run `makemigrations` + `migrate`
    // here so `cargo run` Just Worked on a fresh database, and that convenience
    // cost more than it saved:
    //
    // Under `cargo-watch`, every source save re-runs this. A model edited
    // half-way through a change therefore had a migration GENERATED from that
    // intermediate state and APPLIED within seconds — before the change was
    // finished. Editing the model further and regenerating the file produced a
    // migration with the same id, which `migrate` skips (it tracks by name), so
    // the database kept a schema that no longer matched any file. It surfaced as
    // a 500 on insert for a column that existed in the migration and not in the
    // table, and no test caught it: throwaway test databases are always fresh, so
    // they only ever saw the final, correct file.
    //
    // Migrations are now explicit — `cargo run -- makemigrations` and
    // `cargo run -- migrate` — so a schema change happens when a human decides it
    // does, not as a side effect of saving a file.
    let argv: Vec<String> = std::env::args().collect();
    let user_invoked_cli = argv.iter().skip(1).any(|a| !a.starts_with('-'));
    if !user_invoked_cli {
        warn_if_migrations_pending().await;
        // First-run data. `seed::all()` is idempotent — see seed/mod.rs.
        // Non-fatal: on a fresh database the tables do not exist yet, and an
        // unmigrated database should say so plainly rather than fail to boot
        // with a raw SQL error.
        if let Err(err) = seed::all().await {
            eprintln!("seed: skipped ({err})");
            eprintln!("      If this database is new, run `cargo run -- migrate` first.");
        }
    }

    umbral_cli::dispatch(app).await
}

// ---------------------------------------------------------------------------
// Boot helpers
// ---------------------------------------------------------------------------

/// Say loudly that the schema is behind, without changing it.
///
/// Read-only on purpose: the whole point of dropping auto-migrate is that boot
/// does not alter the database. This only tells the human what to run.
async fn warn_if_migrations_pending() {
    match umbral::migrate::check_pending_safety().await {
        Ok(ops) if !ops.is_empty() => {
            eprintln!("migrations: {} pending operation(s) NOT applied.", ops.len());
            eprintln!("            Run `cargo run -- migrate` to apply them.");
        }
        Ok(_) => {}
        // A database with no migration table at all lands here on first run.
        Err(err) => {
            eprintln!("migrations: could not be checked ({err}).");
            eprintln!("            If this database is new, run `cargo run -- migrate`.");
        }
    }
}

#[cfg(test)]
mod timeout_tests {
    #[test]
    fn the_request_timeout_outlasts_the_slowest_design_budget() {
        // A design_screenshot `theme:"all"` may run for its whole budget; the
        // app's TimeoutLayer must not answer 408 before it can reply.
        let budget = std::time::Duration::from_millis(taskflow_design::screenshots::ALL_BUDGET_MS);
        assert!(super::REQUEST_TIMEOUT >= budget + std::time::Duration::from_secs(20), "{:?}", super::REQUEST_TIMEOUT);
    }
}
