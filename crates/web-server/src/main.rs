mod access;
mod acp;
mod attachments;
mod autostart;
mod background;
mod catalog;
mod cli;
mod compat;
mod diagnostics;
mod doctor;
mod entry;
mod generation;
mod host;
mod mutations;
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    #[serde(skip)]
    cli: Option<cli::Cli>,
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
    settings_write: Mutex<()>,
    diagnostics: Arc<diagnostics::Diagnostics>,
    updates: updates::Updates,
    file_search: codexly_service::workspace::ProjectFileSearch,
    receipts: mutations::Receipts,
    config: Config,
    temporary_cwd: PathBuf,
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

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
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
    start(read_config()?).await
}

async fn start(mut config: Config) -> entry::Result<()> {
    let mut cli = config.cli.take();
    if let Some(cli) = &mut cli {
        cli.begin().await?;
    }
    let result = serve(config, &mut cli).await;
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
    Ok(serde_json::from_str(&line)?)
}

async fn serve(
    mut config: Config,
    cli: &mut Option<cli::Cli>,
) -> Result<(), Box<dyn std::error::Error>> {
    if !config.host.is_loopback() && config.access.is_none() {
        return Err("LAN requires authentication".into());
    }
    let mut port = config.port;
    // 直接绑定以避免探测与监听之间的竞态。嵌入调用沿用单端口应答协议。
    let listener = loop {
        match TcpListener::bind((config.host, port)).await {
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
                if cli.is_none() {
                    println!("EADDRINUSE");
                    return Ok(());
                }
                port = port
                    .checked_add(1)
                    .ok_or("AddrInUse: 端口 65535 已被占用")?;
            }
            result => break result?,
        }
    };
    // 嵌入式调用默认不扫描用户主目录。迁移结束前不开放任何业务请求。
    let root = config.application_directory.clone();
    let sources = std::mem::take(&mut config.legacy_directories);
    let _owner = tokio::task::spawn_blocking(move || {
        codexly_service::app_data_migration::prepare(&root, &sources)
    })
    .await?
    .inspect_err(|error| {
        if let Some(cli) = cli {
            cli.storage_failed(&config.application_directory, error);
        }
    })?;
    let catalog = LocalCatalog::at(&config.application_directory)?;
    // 正常启动与桌面使用一致的旧指令优先级；嵌入调用的自定义数据目录不扫描用户主目录。
    if cli.is_some()
        && let Some(home) = config.application_directory.parent()
        && codexly_service::local_catalog::migrate_global_instructions(
            &config.application_directory,
            home,
        )
        .await
        .is_err()
    {
        eprintln!("旧全局指令导入失败，原文件已保留");
    }
    // 首次提交直接写入 cwd，需与 ACP 创建任务使用的真实路径一致。保留配置原值以识别旧链接。
    // 目录暂不可用时沿用原配置，交给具体接口处理，避免阻断其他项目启动。
    let temporary_cwd = tokio::fs::canonicalize(&config.standalone_cwd)
        .await
        .map(|root| PathBuf::from(codexly_service::local_catalog::project_path(&root)))
        .unwrap_or_else(|_| config.standalone_cwd.clone());
    let state = Arc::new(Server {
        temporary_cwd,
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
    let ipc = host::start_link(&state).await?;
    let watcher = tokio::spawn(async move {
        catalog
            .observe_changes(cursor, |change| {
                let _ = events.send(change);
            })
            .await
    });
    let uploads = tokio::spawn(attachments::collect(state.clone()));
    let result = serve_http(state.clone(), listener, cli).await;
    uploads.abort();
    watcher.abort();
    // 启动失败和正常退出共用收尾路径。宿主退出、恢复中断任务后才能释放 IPC 持有的目录锁。
    state.host.close().await;
    ipc.abort();
    let _ = ipc.await;
    result
}

async fn serve_http(
    state: App,
    listener: TcpListener,
    cli: &mut Option<cli::Cli>,
) -> Result<(), Box<dyn std::error::Error>> {
    if cli.as_ref().is_some_and(|cli| cli.stop.is_cancelled()) {
        return Ok(());
    }
    // CLI 只在共享宿主真正响应后公布地址。沿用持锁进程的宿主，避免多实例各自启动。
    if cli.is_some() {
        let check = host::call(&state, "agents.progress", json!({}), Value::Null);
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), check).await;
        if !matches!(result, Ok(Ok(ref progress)) if progress["operations"].is_array()) {
            return Err("Web 启动失败，ACP 宿主未正常响应。请检查系统兼容性和执行权限，并重新安装 Codexly。".into());
        }
    }
    let app = router(state.clone());
    let stop = cli.as_ref().map(|cli| cli.stop.clone()).unwrap_or_default();
    let port = listener.local_addr()?.port();
    let shutdown = if let Some(cli) = cli {
        let signal = cli::signal()?;
        cli.ready(&state.config, port, stop.clone()).await?;
        Some(signal)
    } else {
        // 测试和开发工具持有父进程管道，关闭 stdin 仍代表显式退出。
        let closed = stop.clone();
        std::thread::spawn(move || {
            let _ = io::stdin().lock().read_line(&mut String::new());
            closed.cancel();
        });
        println!("{port}");
        None
    };
    let scheduler = tokio::spawn(plans::schedule(state.clone(), stop.clone()));
    let server = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(stop.clone().cancelled_owned())
    .into_future();
    tokio::pin!(server);
    let mut reason = None;
    let result = tokio::select! {
        result = &mut server => Some(result),
        _ = stop.cancelled() => None,
        received = async { if let Some(signal) = shutdown { signal.await } else { std::future::pending().await } } => {
            reason = Some(received);
            None
        }
    };
    stop.cancel();
    if let Some(cli) = cli {
        cli.stopping(reason);
    }
    // 给请求和调度器两秒收尾，避免长连接阻断宿主清理。
    let drained = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        let result = match result {
            Some(r) => r,
            None => server.await,
        };
        (result, scheduler.await)
    })
    .await;
    if let Ok((result, scheduled)) = drained {
        result?;
        scheduled??;
    } else {
        eprintln!("[警告] Web 请求或调度任务未及时结束，已停止服务。");
    }
    Ok(())
}
