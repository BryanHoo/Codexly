mod access;
mod acp;
mod attachments;
mod background;
mod catalog;
mod compat;
mod diagnostics;
mod generation;
mod host;
mod mutations;
mod pets;
mod plans;
#[cfg(feature = "e2e")]
mod probe;
mod questions;
mod search;
mod settings;
mod submissions;
mod tasks;
mod todos;
mod updates;
mod workspace;
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Request, State, rejection::JsonRejection},
    http::{HeaderValue, StatusCode},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use codexly_service::local_catalog::LocalCatalog;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead},
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
};
use tokio::{
    net::TcpListener,
    sync::{Mutex, broadcast},
};
use tower_http::services::ServeDir;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    host: std::net::Ipv4Addr,
    port: u16,
    application_directory: PathBuf,
    static_root: PathBuf,
    standalone_cwd: PathBuf,
    node: PathBuf,
    node_version: String,
    arch: String,
    platform: String,
    package_update: PathBuf,
    capabilities: Value,
    acp_host: PathBuf,
    access: Option<access::Access>,
    #[serde(default)]
    allowed_hosts: Vec<String>,
    #[serde(default)]
    workspace_roots: Vec<PathBuf>,
}

type App = Arc<Server>;
type Input = Result<Json<Value>, JsonRejection>;
struct Server {
    settings_write: Mutex<()>,
    diagnostics: Arc<diagnostics::Diagnostics>,
    updates: updates::Updates,
    file_search: codexly_service::workspace::ProjectFileSearch,
    receipts: mutations::Receipts,
    config: Config,
    catalog: LocalCatalog,
    sessions: Mutex<access::Sessions>,
    events: broadcast::Sender<Value>,
    streams: Arc<codexly_service::events::Events>,
    link: Arc<codexly_service::acp_link::AcpLink>,
    host: host::Host,
    plan_wake: tokio::sync::Notify,
}

fn error(code: StatusCode, kind: &str, message: &str) -> Response {
    (
        code,
        Json(json!({"code":kind,"message":message,"retryable":false})),
    )
        .into_response()
}
fn invalid() -> Response {
    error(
        StatusCode::BAD_REQUEST,
        "INVALID_REQUEST",
        "Request is invalid",
    )
}
fn missing() -> Response {
    error(StatusCode::NOT_FOUND, "NOT_FOUND", "Route not found")
}

async fn assets(State(state): State<App>, mut req: Request) -> Response {
    let path = req.uri().path();
    if path.starts_with("/v1/") {
        return missing();
    }
    if !path.starts_with("/assets/") && std::path::Path::new(path).extension().is_none() {
        *req.uri_mut() = axum::http::Uri::from_static("/index.html");
    }
    if !req.uri().path().starts_with("/assets/") {
        req.headers_mut().remove("if-modified-since");
        req.headers_mut().remove("if-none-match");
    }
    match ServeDir::new(&state.config.static_root)
        .precompressed_br()
        .precompressed_gzip()
        .try_call(req)
        .await
    {
        Ok(response) => response.into_response(),
        Err(_) => missing(),
    }
}
fn router(state: App) -> Router {
    let app = Router::new();
    #[cfg(feature = "e2e")]
    let app = app.merge(probe::routes());
    // 临时任务没有项目 ID。两种入口共用同一组处理器，路径参数只在边界解析一次。
    let mut app = settings::routes(compat::routes(acp::routes(app)))
        .route("/v1/search/tasks", get(search::tasks));
    let mut writes = settings::writes(compat::writes(acp::writes(Router::new())));
    for prefix in ["/v1/projects/{id}", "/v1/temporary"] {
        let task = format!("{prefix}/tasks/{{task}}");
        for action in ["memory", "background-terminals", "mcp-servers"] {
            app = app.route(&format!("{task}/{action}"), get(host::action));
        }
        app = app
            .route(&format!("{task}/navigation"), get(host::navigation))
            .route(&format!("{task}/unsubscribe"), post(host::action));
        for action in [
            "session/stop",
            "review",
            "feedback",
            "compact",
            "mcp-servers/retry",
            "background-terminals/{terminal}/terminate",
        ] {
            writes = writes.route(&format!("{task}/{action}"), post(host::action));
        }
        app = workspace::routes(app, prefix)
            .route(&format!("{task}/async-questions"), get(questions::list))
            .route(
                &format!("{prefix}/attachments/{{kind}}"),
                get(attachments::read)
                    .post(attachments::upload)
                    .layer(DefaultBodyLimit::max(513 * 1024 * 1024)),
            )
            .route(&format!("{task}/acp/session"), get(acp::session))
            .route(&format!("{task}/acp/config"), get(acp::session))
            .route(
                &format!("{task}/command-output/{{output}}"),
                get(acp::output),
            )
            .route(&format!("{prefix}/tasks"), get(catalog::tasks))
            .route(&format!("{prefix}/tasks/catalog"), get(catalog::tasks))
            .route(&format!("{prefix}/events"), get(access::events))
            .route(
                &format!("{task}/search-occurrences"),
                get(search::occurrences),
            )
            .route(
                &format!("{task}/attachments/{{attachment}}"),
                get(attachments::history),
            )
            .route(&format!("{task}/session-id"), get(catalog::session))
            .route(&task, get(host::task))
            .route(&format!("{task}/queue"), get(host::task))
            .route(
                &format!("{prefix}/acp/{{engine}}/preview"),
                post(submissions::preview),
            )
            .route(
                &format!("{prefix}/submissions/{{key}}/stop"),
                post(submissions::stop),
            );
        writes = workspace::writes(writes, prefix)
            .route(
                &format!("{prefix}/attachments/{{kind}}/host"),
                post(attachments::import_host),
            )
            .route(&format!("{prefix}/open"), post(workspace::open))
            .route(
                &format!("{prefix}/prompt-optimization"),
                post(generation::generate),
            )
            .route(
                &format!("{prefix}/git/commit-message"),
                post(generation::generate),
            )
            .route(
                &format!("{task}/async-questions/dismiss"),
                post(questions::change),
            )
            .route(
                &format!("{task}/async-questions/{{question}}/answer"),
                post(questions::change),
            )
            .route(
                &format!("{task}/acp/config"),
                axum::routing::put(acp::session),
            )
            .route(
                &format!("{task}/attachments/{{attachment}}/open"),
                post(attachments::open),
            )
            .route(
                &format!("{task}/goal"),
                axum::routing::put(acp::session).delete(acp::session),
            )
            .route(&format!("{task}/acp/rewind"), post(acp::session))
            .route(&format!("{task}/acp/background/cancel"), post(acp::session))
            .route(
                &format!("{task}/pending-requests/{{request}}/resolve"),
                post(acp::session),
            )
            .route(&format!("{prefix}/tasks"), post(tasks::start))
            .route(&format!("{prefix}/submissions"), post(submissions::submit))
            .route(&format!("{task}/queue"), post(submissions::queue))
            .route(
                &format!("{task}/queue/{{item}}"),
                axum::routing::put(submissions::queue).delete(submissions::queue),
            )
            .route(
                &format!("{task}/queue/reorder"),
                axum::routing::put(submissions::queue),
            )
            .route(&format!("{task}/queue/start"), post(submissions::queue))
            .route(
                &format!("{prefix}/tasks/archived"),
                axum::routing::delete(tasks::delete_archived),
            )
            .route(&task, axum::routing::delete(tasks::manage))
            .route(&format!("{task}/turns/{{turn}}/steer"), post(tasks::turn))
            .route(&format!("{task}/pin"), axum::routing::put(tasks::manage))
            .route(
                &format!("{task}/turns/{{turn}}/interrupt"),
                post(tasks::turn),
            );
        for action in ["rename", "archive", "unarchive", "fork"] {
            writes = writes.route(&format!("{task}/{action}"), post(tasks::manage));
        }
    }
    let writes = writes
        .route("/v1/projects/{id}/todos", post(todos::write))
        .route(
            "/v1/projects/{id}/todos/{todo}",
            axum::routing::put(todos::write).delete(todos::write),
        )
        .route("/v1/projects/{id}/todos/{todo}/import", post(todos::write))
        .route(
            "/v1/acp/plans/{plan}",
            axum::routing::delete(plans::delete).put(plans::save),
        )
        .route("/v1/acp/plans/{plan}/run", post(plans::run_now))
        .route("/v1/acp/plans/{plan}/resources", post(plans::stage))
        .route("/v1/project-directories", post(catalog::create_directory))
        .route("/v1/app-update", post(updates::install))
        .route("/v1/pets/downloads", post(pets::download))
        .route("/v1/projects", post(catalog::add))
        .route("/v1/projects/{id}/remove", post(catalog::remove))
        .route("/v1/projects/{id}/rename", post(catalog::rename))
        .route("/v1/projects/order", axum::routing::put(catalog::order))
        .route(
            "/v1/application-preferences",
            axum::routing::patch(catalog::patch).layer(DefaultBodyLimit::max(262144)),
        )
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            mutations::run,
        ));
    app.merge(writes)
        .route(
            "/v1/health",
            get(|| async { Json(json!({"status":"ok","version":1})) }),
        )
        .route(
            "/v1/capabilities",
            get(|State(state): State<App>| async move { Json(state.config.capabilities.clone()) }),
        )
        .route("/v1/project-directories", get(catalog::directories))
        .route("/v1/workbench-background/bing", get(background::image))
        .route(
            "/v1/workbench-background/bing/image",
            get(background::image),
        )
        .route(
            "/v1/workbench-background/bing/catalog",
            get(background::catalog),
        )
        .route("/v1/host-files", get(catalog::directories))
        .route("/v1/access", get(access::info))
        .route("/v1/access/pair", post(access::pair))
        .route("/v1/access/logout", post(access::logout))
        .route(
            "/v1/saved-prompts",
            post(catalog::prompts).layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route("/v1/pets", get(pets::list))
        .route("/v1/pets/assets/{asset}", get(pets::asset))
        .route("/v1/projects", get(catalog::projects))
        .route("/v1/projects/{id}/todos", get(todos::list))
        .route("/v1/application-preferences", get(catalog::preferences))
        .route("/v1/acp/agents/{engine}", get(host::inspect))
        .route("/v1/scheduled-tasks/preview", post(plans::preview))
        .route("/v1/acp/plans", get(plans::list))
        .route("/v1/acp/plans/events", get(access::events))
        .route("/v1/acp/plans/{plan}", get(plans::read))
        .route("/v1/acp/plans/{plan}/history", get(plans::history))
        .route("/v1/workbench/events", get(access::events))
        .route(
            "/v1/tasks/activity",
            get(|State(state): State<App>| async move { Json(state.streams.activities().await) }),
        )
        .route("/v1/tasks/completed/query", post(catalog::completed))
        .route("/v1/tasks/activity/acknowledge", post(catalog::acknowledge))
        .route("/v1/scheduled-tasks/events", get(access::events))
        .route("/v1/diagnostics", get(diagnostics::snapshot))
        .route(
            "/v1/diagnostics/archive",
            post(diagnostics::archive).layer(DefaultBodyLimit::max(36 * 1024 * 1024)),
        )
        .route("/v1/diagnostics/downloads/{id}", get(diagnostics::download))
        .route(
            "/v1/metrics/events",
            get(|State(state): State<App>| async move { Json(state.streams.metrics().await) }),
        )
        .route("/v1/app-info", get(updates::info))
        .route("/v1/app-update/progress", get(updates::progress))
        .route("/v1/models", get(host::models))
        .route("/v1/acp/registry", get(host::registry))
        .route("/v1/acp/registry/progress", get(host::progress))
        .route("/v1/acp/agents/{engine}/defaults", get(host::agent))
        .route("/v1/acp/agents/{engine}/providers", get(host::agent))
        .route("/v1/acp/agents/{engine}/quota", get(host::agent))
        .route(
            "/v1/acp/agents/{engine}/config-cache",
            get(host::agent).post(host::refresh),
        )
        .route(
            "/v1/acp/agents/{engine}/settings-snapshot",
            get(host::agent).post(host::refresh),
        )
        .fallback(assets)
        .layer(middleware::from_fn_with_state(state.clone(), access::guard))
        .with_state(state)
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // 配对口令只通过匿名管道接收，禁止写入命令行或诊断日志。
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    let config: Config = serde_json::from_str(&line)?;
    if !config.host.is_loopback() && config.access.is_none() {
        return Err("LAN requires authentication".into());
    }
    let listener = match TcpListener::bind((config.host, config.port)).await {
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
            println!("EADDRINUSE");
            return Ok(());
        }
        result => result?,
    };
    let catalog = LocalCatalog::at(&config.application_directory)?;
    let state = Arc::new(Server {
        settings_write: Mutex::default(),
        updates: Default::default(),
        diagnostics: Arc::default(),
        catalog,
        file_search: Default::default(),
        receipts: mutations::Receipts::default(),
        config,
        sessions: Mutex::default(),
        events: broadcast::channel(128).0,
        streams: Arc::default(),
        link: Arc::default(),
        host: host::Host::default(),
        plan_wake: Default::default(),
    });
    let cursor = state
        .catalog
        .change_cursor()
        .await
        .map_err(|_| io::Error::other("Catalog unavailable"))?;
    let catalog = state.catalog.clone();
    let events = state.events.clone();
    let watcher = tokio::spawn(async move {
        catalog
            .observe_changes(cursor, |change| {
                let _ = events.send(change);
            })
            .await
    });
    let ipc = host::start_link(&state).await?;
    let app = router(state.clone());
    let stop = tokio_util::sync::CancellationToken::new();
    let scheduler = tokio::spawn(plans::schedule(state.clone(), stop.clone()));
    let (shutdown, closed) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = io::stdin().lock().read_line(&mut String::new());
        let _ = shutdown.send(());
    });
    println!("{}", listener.local_addr()?.port());
    let shutdown_stop = stop.clone();
    let result = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = closed.await;
        shutdown_stop.cancel();
    })
    .await;
    stop.cancel();
    watcher.abort();
    let scheduled = scheduler.await;
    state.host.close().await;
    ipc.abort();
    let _ = ipc.await;
    result?;
    scheduled??;
    Ok(())
}
