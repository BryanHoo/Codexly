mod access;
mod acp;
mod attachments;
mod autostart;
mod background;
mod catalog;
mod cli;
mod compat;
mod connections;
mod daemon;
mod diagnostics;
mod doctor;
mod entry;
mod gateway;
mod generation;
mod host;
mod mutations;
mod native;
mod package_update;
mod pets;
mod plans;
#[cfg(feature = "e2e")]
mod probe;
mod questions;
mod search;
mod settings;
mod start_options;
mod submissions;
mod tasks;
mod todos;
mod update_registry;
mod updates;
mod visibility;
mod web_access;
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
use tower_http::{
    compression::{CompressionLayer, CompressionLevel, predicate::SizeAbove},
    services::ServeDir,
};

#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    #[serde(default)]
    desktop_web: bool,
    #[serde(default)]
    idle_timeout_ms: Option<u64>,
    host: std::net::Ipv4Addr,
    port: u16,
    application_directory: PathBuf,
    #[serde(default)]
    legacy_directories: Vec<PathBuf>,
    static_root: PathBuf,
    standalone_cwd: PathBuf,
    node: PathBuf,
    node_version: Option<String>,
    managed_path: Option<String>,
    acp_host: PathBuf,
    acp_host_script: Option<PathBuf>,
    access: Option<access::Access>,
    #[serde(default)]
    allow_external_files: bool,
    #[serde(default)]
    allowed_hosts: Vec<String>,
    #[serde(default)]
    workspace_roots: Vec<PathBuf>,
}

type App = Arc<Server>;
type Input = Result<Json<Value>, JsonRejection>;
struct Server {
    shared: Arc<Backend>,
    config: Config,
    temporary_cwd: PathBuf,
    sessions: Mutex<access::Sessions>,
    file_search: codexly_service::workspace::ProjectFileSearch,
    executable: PathBuf,
    policy: [u8; 32],
}

impl std::ops::Deref for Server {
    type Target = Backend;
    fn deref(&self) -> &Backend {
        &self.shared
    }
}

struct Backend {
    started_at_ms: i64,
    activity: daemon::Activity,
    teardown: tokio::sync::mpsc::Sender<codexly_daemon_client::Incoming>,
    bootstrap: codexly_daemon_client::Bootstrap,
    settings_write: Mutex<()>,
    connections: connections::Connections,
    legacy_drafts: tokio::sync::OnceCell<()>,
    legacy_questions: tokio::sync::OnceCell<codexly_service::local_catalog::questions::Legacy>,
    diagnostics: Arc<diagnostics::Diagnostics>,
    updates: updates::Updates,
    receipts: Mutex<mutations::Receipts>,
    catalog: LocalCatalog,
    events: broadcast::Sender<Value>,
    native_events: broadcast::Sender<Value>,
    streams: Arc<codexly_service::events::Events>,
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
    // 嵌入端误把数据目录或祖先设为静态根时，不能公开 SQLite、IPC 凭据和历史附件。
    if path.starts_with("/v1/")
        || state
            .config
            .application_directory
            .starts_with(&state.config.static_root)
    {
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
fn router(state: App, control: Option<web_access::Control>) -> Router {
    let app = web_access::routes(control).merge(connections::routes(&state));
    #[cfg(feature = "e2e")]
    let app = app.merge(probe::routes());
    // 临时任务没有项目 ID。两种入口共用同一组处理器，路径参数只在边界解析一次。
    let mut app = settings::routes(compat::routes(acp::routes(app)));
    // 只对大块 JSON 读取接口协商压缩，认证、文件下载和实时事件保持原有传输方式。
    let mut reads = Router::new().route("/v1/search/tasks", get(search::tasks));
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
        reads = workspace::reads(reads, prefix)
            .route(&task, get(host::task))
            .route(&format!("{prefix}/tasks"), get(catalog::tasks))
            .route(&format!("{prefix}/tasks/catalog"), get(catalog::tasks))
            .route(
                &format!("{task}/command-output/{{output}}"),
                get(acp::output),
            )
            .route(
                &format!("{task}/search-occurrences"),
                get(search::occurrences),
            );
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
            .route(&format!("{prefix}/events"), get(access::events))
            .route(
                &format!("{task}/attachments/{{attachment}}"),
                get(attachments::history),
            )
            .route(&format!("{task}/session-id"), get(catalog::session))
            .route(&format!("{task}/queue"), get(host::task))
            .route(
                &format!("{prefix}/acp/{{engine}}/preview"),
                post(submissions::preview),
            )
            .route(
                &format!("{prefix}/submissions/receipt"),
                post(submissions::receipt),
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
                post(generation::generate).layer(DefaultBodyLimit::max(mutations::GIT_BODY_LIMIT)),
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
        .route("/v1/projects/{id}/relink", post(catalog::relink))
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
    let reads = reads.route_layer(
        CompressionLayer::new()
            .quality(CompressionLevel::Precise(1))
            .compress_when(SizeAbove::new(4096)),
    );
    app.merge(reads)
        .merge(writes)
        .route(
            "/v1/health",
            get(|| async { Json(json!({"status":"ok","version":1})) }),
        )
        .route("/v1/capabilities", get(capabilities))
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
        .route("/v1/tasks/activity", get(visibility::activities))
        .route("/v1/tasks/completed/query", post(catalog::completed))
        .route("/v1/tasks/activity/acknowledge", post(catalog::acknowledge))
        .route("/v1/scheduled-tasks/events", get(access::events))
        .route("/v1/diagnostics", get(diagnostics::snapshot))
        .route(
            "/v1/diagnostics/archive",
            post(diagnostics::archive).layer(DefaultBodyLimit::max(36 * 1024 * 1024)),
        )
        .route("/v1/diagnostics/downloads/{id}", get(diagnostics::download))
        .route("/v1/metrics/events", get(visibility::metrics))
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
// 能力仅描述应用已实现的操作，不启动宿主或读取账号配置。
async fn capabilities() -> Json<Value> {
    Json(json!({
        "runtime":"acp", "provider":"codex",
        "feedback":{"upload":false},
        "goals":{"clear":false,"read":false,"update":false},
        "skills":{"list":false,"use":false},
        "tasks":{"fork":true,"list":true,"read":true,"start":true},
        "turns":{"compact":false,"interrupt":true,"review":false,"start":true,"steer":false}
    }))
}

fn main() {
    // 只有后台承担并发业务。启动器、控制命令和转发只需一个异步事件循环，
    // 不为每个监听端口再创建一组与 CPU 核心数相同的线程。
    let mut runtime = if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--daemon")
    {
        tokio::runtime::Builder::new_multi_thread()
    } else {
        tokio::runtime::Builder::new_current_thread()
    };
    let result = runtime
        .enable_all()
        .build()
        .map_err(Into::into)
        .and_then(|runtime| runtime.block_on(run()));
    if let Err(error) = result {
        eprintln!("[错误] {error}");
        std::process::exit(1);
    }
}

async fn run() -> entry::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    let cmd = command
        .as_deref()
        .and_then(std::ffi::OsStr::to_str)
        .unwrap_or_default();
    if cmd == "--daemon" && args.len() == 0 {
        return daemon::run().await;
    }
    if cmd == "--desktop-web" && args.len() == 0 {
        return gateway::desktop().await;
    }
    if cmd == "--cli" || cmd == "--autostart" || cmd == "autostart" {
        return entry::dispatch(cmd, args.collect()).await;
    }
    if command.is_some() && cmd != "--doctor-storage" {
        if cmd == "--apply-update" && args.len() == 3 {
            let exe = PathBuf::from(args.next().ok_or("Missing executable")?);
            let node = PathBuf::from(args.next().ok_or("Missing Node")?);
            let requested = args.next().ok_or("Missing version")?;
            package_update::apply(exe, node, requested.to_str().ok_or("Invalid version")?).await;
            return Ok(());
        }
        if cmd == "--doctor" {
            return doctor::run(args).await;
        }
        return entry::dispatch("direct", std::env::args_os().skip(1).collect()).await;
    }
    if command.as_deref() == Some(std::ffi::OsStr::new("--doctor-storage")) {
        // doctor 与正常启动共用迁移及连接配置，完成后仅输出诊断结果。
        let root = PathBuf::from(args.next().ok_or("Missing application directory")?);
        let sources: Vec<PathBuf> = args.map(PathBuf::from).collect();
        let _owner = codexly_service::app_data_migration::prepare(&root, &sources)?;
        println!("{}", LocalCatalog::at(&root)?.diagnose()?);
        return Ok(());
    }
    start(read_config()?, None).await
}

async fn start(config: Config, mut cli: Option<cli::Cli>) -> entry::Result<()> {
    if let Some(cli) = &mut cli {
        cli.begin().await?;
    }
    let result = gateway::serve(config, &mut cli).await;
    if let Some(mut cli) = cli
        && let Err(err) = cli.finish(result.is_ok())
    {
        eprintln!("[警告] 无法保存 Web 退出状态或日志：{err}");
    }
    result
}

fn read_config() -> Result<Config, Box<dyn std::error::Error>> {
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    // stdin 仅供嵌入调用及就绪探测，不能借此注入托管状态或写入自选日志路径。
    let mut config: Config = serde_json::from_str(&line)?;
    config.desktop_web = false;
    Ok(config)
}
