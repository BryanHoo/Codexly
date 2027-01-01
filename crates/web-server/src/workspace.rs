use super::*;
use axum::{
    extract::{Path, Query},
    http::Uri,
};
use codexly_service::workspace::{self as service, WorkspaceError};
use std::collections::HashMap;
type Params = HashMap<String, String>;
type Reply = Result<Json<Value>, Response>;

pub fn reads(mut app: Router<App>, prefix: &str) -> Router<App> {
    for resource in ["tree", "source", "text", "text/revision"] {
        app = app.route(&format!("{prefix}/files/{resource}"), get(read));
    }
    for resource in [
        "status",
        "history",
        "commit-files",
        "commit-diff",
        "worktrees",
    ] {
        app = app.route(&format!("{prefix}/git/{resource}"), get(git));
    }
    app.route(&format!("{prefix}/files/search"), get(search_files))
}

pub fn routes(app: Router<App>, prefix: &str) -> Router<App> {
    app.route(&format!("{prefix}/open-capabilities"), get(capabilities))
        .route(&format!("{prefix}/files/image"), get(preview))
        .route(&format!("{prefix}/files/pdf"), get(preview))
        .route(&format!("{prefix}/files/download"), get(download))
        .route(
            &format!("{prefix}/files/text"),
            post(save).layer(DefaultBodyLimit::max(6 * service::MAX_TEXT_BYTES + 8192)),
        )
}

pub fn failure(e: WorkspaceError) -> Response {
    let code = e.code();
    match e {
        WorkspaceError::GitMutationInProgress => error(StatusCode::CONFLICT, code, &e.to_string()),
        WorkspaceError::SnapshotMismatch => (StatusCode::CONFLICT,Json(json!({"code":"GIT_STATUS_CHANGED","message":"Git working tree changed","retryable":true}))).into_response(),
        WorkspaceError::TextFileConflict => {
            error(StatusCode::CONFLICT, code, "File changed on disk")
        }
        WorkspaceError::InvalidPath | WorkspaceError::TextFileUnsupported => error(
            StatusCode::BAD_REQUEST,
            code,
            "Invalid workspace path or file",
        ),
        WorkspaceError::Io(e) if e.kind() == io::ErrorKind::PermissionDenied => {
            error(StatusCode::FORBIDDEN, code, "File access denied by the operating system")
        }
        WorkspaceError::Io(e) if e.kind() == io::ErrorKind::NotFound => error(
            StatusCode::NOT_FOUND,
            "PROJECT_FILE_NOT_FOUND",
            "File or folder not found",
        ),
        _ => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            code,
            "Workspace operation failed",
        ),
    }
}

// 保留原有 HTTP 状态，只传递确定的拒绝原因，不暴露宿主路径或系统错误详情。
pub fn outside_workspace() -> Response {
    error(
        StatusCode::BAD_REQUEST,
        "PROJECT_PATH_OUTSIDE_WORKSPACE",
        "Path outside the allowed workspace",
    )
}

pub async fn root(state: &Server, path: &Params, q: &Params) -> Result<PathBuf, Response> {
    let id = catalog::scope(path).ok_or_else(missing)?;
    if id == "temporary" {
        // 网络入口的无任务请求也必须使用受管临时工作区，不能将 CLI 的启动目录
        // （默认是用户主目录）当成所有配对设备都能访问的临时目录。
        if state.config.remote_files() && state.config.workspace_roots.is_empty() {
            return managed_root(state, id).await;
        }
        return tokio::fs::canonicalize(&state.temporary_cwd)
            .await
            .map_err(|e| failure(e.into()));
    }
    let path = q.get("rootPath").ok_or_else(invalid)?;
    authorized_root(state, id, path).await
}

pub fn root_failure(err: codexly_service::project_root::RootError) -> Response {
    use codexly_service::project_root::RootError;
    match err {
        RootError::Missing => error(
            StatusCode::NOT_FOUND,
            "PROJECT_NOT_FOUND",
            "Project not found",
        ),
        RootError::Invalid => error(
            StatusCode::BAD_REQUEST,
            "PROJECT_ROOT_INVALID",
            "Invalid project root",
        ),
        RootError::Catalog(_) => error(
            StatusCode::SERVICE_UNAVAILABLE,
            "PROVIDER_ERROR",
            "Project catalog unavailable",
        ),
    }
}

pub async fn authorized_root(state: &Server, id: &str, path: &str) -> Result<PathBuf, Response> {
    if !std::path::Path::new(path).is_absolute() {
        return Err(root_failure(
            codexly_service::project_root::RootError::Invalid,
        ));
    }
    let (root, _) = codexly_service::project_root::resolve(&state.catalog, id, path)
        .await
        .map_err(root_failure)?;
    // Git 工作树可能位于注册项目的同级目录。浏览器仍须遵守 CLI 指定的工作区边界。
    if !catalog::allowed(state, &root).await {
        return Err(outside_workspace());
    }
    Ok(root)
}

// 目录树、索引及项目管理操作始终受项目边界约束。
async fn check_path(root: &std::path::Path, relative: &str) -> Result<(), Response> {
    let path = std::path::Path::new(relative);
    if path.is_absolute()
        && !path.starts_with(root)
        && !path.starts_with(codexly_service::local_catalog::project_path(root))
    {
        return Err(outside_workspace());
    }
    checked_target(root, relative, false).await.map(|_| ())
}

async fn checked_target(
    root: &std::path::Path,
    relative: &str,
    reveal: bool,
) -> Result<PathBuf, Response> {
    let mut path = root.to_owned();
    let mut missing = false;
    for part in relative.split('/') {
        if part == ".." {
            return Err(outside_workspace());
        }
        if part.eq_ignore_ascii_case(".git") {
            return Err(error(
                StatusCode::BAD_REQUEST,
                "PROJECT_PATH_PROTECTED",
                "Protected Git directory",
            ));
        }
        if matches!(part, "" | ".") || part.contains(['\\', ':', '\0']) {
            return Err(failure(WorkspaceError::InvalidPath));
        }
        // 遇到不存在的目录后仍需校验尾部每一段，拒绝越界和受保护路径。
        if missing {
            continue;
        }
        path.push(part);
        let metadata = match tokio::fs::symlink_metadata(&path).await {
            Ok(metadata) => metadata,
            Err(e) if reveal && e.kind() == std::io::ErrorKind::NotFound => {
                path.pop();
                missing = true;
                continue;
            }
            Err(e) => return Err(failure(e.into())),
        };
        if metadata.is_symlink() {
            return Err(error(
                StatusCode::BAD_REQUEST,
                "PROJECT_PATH_SYMLINK",
                "Symbolic links are not supported",
            ));
        }
        if !metadata.is_file() && !metadata.is_dir() {
            return Err(failure(WorkspaceError::InvalidPath));
        }
    }
    let resolved = tokio::fs::canonicalize(path)
        .await
        .map_err(|e| failure(e.into()))?;
    if !resolved.starts_with(root) {
        return Err(outside_workspace());
    }
    Ok(resolved)
}

pub async fn managed_root(state: &Server, id: &str) -> Result<PathBuf, Response> {
    let (_, root) = tasks::access(state)
        .resolve(&state.catalog, id, None)
        .await
        .map_err(tasks::failure)?;
    tokio::fs::canonicalize(root)
        .await
        .map_err(|e| failure(e.into()))
}

pub fn external_files(config: &Config) -> bool {
    // 反向代理域名不等同于本机使用，只有启用了配对的服务才可显式扩大远程访问。
    config.workspace_roots.is_empty()
        && (!config.remote_files() || (config.access.is_some() && config.allow_external_files))
}

async fn file_root(state: &Server, path: &Params, q: &Params) -> Result<PathBuf, Response> {
    // 聊天中的相对路径唯一归属已登记的任务目录。先复核项目、任务和授权，
    // 避免前端遗留的 rootPath 或另一窗口当前选中的 worktree 改变读写位置。
    if let Some(task) = q.get("taskId") {
        let id = catalog::scope(path).ok_or_else(missing)?;
        let (_, cwd) = tasks::owned_workspace(state, id, task).await?;
        return tokio::fs::canonicalize(cwd)
            .await
            .map_err(|e| failure(e.into()));
    }
    // 独立聊天链接可能不携带 rootPath，仍须确认项目存在并使用服务端登记的根目录。
    if !q.contains_key("rootPath")
        && external_files(&state.config)
        && let Some(id) = catalog::scope(path).filter(|id| *id != "temporary")
    {
        let project = submissions::project(state, id).await?;
        return authorized_root(state, id, project["rootPath"].as_str().ok_or_else(invalid)?).await;
    }
    root(state, path, q).await
}

enum FileUse {
    Content,
    Open,
    Reveal,
}

async fn file_target(
    state: &Server,
    path: &Params,
    q: &Params,
    root: &std::path::Path,
    name: &str,
    usage: FileUse,
) -> Result<PathBuf, Response> {
    let config = &state.config;
    let content = matches!(usage, FileUse::Content);
    let reveal = matches!(usage, FileUse::Reveal);
    // 权限只取自启动配置。局域网授权仅覆盖文件内容，不扩展远程启动宿主应用的范围。
    let external = external_files(config) && (content || config.access.is_none());
    if std::path::Path::new(name)
        .components()
        .any(|p| p.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "PROJECT_PATH_PROTECTED",
            "Protected Git directory",
        ));
    }
    let target = if external {
        service::resolve_user_path(root, name, reveal)
            .await
            .map_err(failure)?
    } else {
        // 聊天链接可能使用已授权根目录的原始写法（如 macOS 的 /var）或真实路径。
        // 只剥离根目录，剩余路径仍逐段校验，不能提前解析文件链接。临时任务忽略请求中的 rootPath。
        let requested = std::path::Path::new(name);
        let name = if requested.is_absolute() {
            let original = if q.contains_key("taskId")
                || (config.remote_files()
                    && config.workspace_roots.is_empty()
                    && catalog::scope(path) == Some("temporary"))
            {
                root
            } else if catalog::scope(path) == Some("temporary") {
                state.config.standalone_cwd.as_path()
            } else {
                std::path::Path::new(q.get("rootPath").ok_or_else(invalid)?)
            };
            let relative = requested
                .strip_prefix(original)
                .or_else(|_| requested.strip_prefix(root))
                .map_err(|_| outside_workspace())?;
            relative.to_str().ok_or_else(invalid)?
        } else {
            name
        };
        #[cfg(windows)]
        let name = &name.replace('\\', "/");
        checked_target(root, name, reveal).await?
    };
    service::check_user_target(&target, &config.application_directory, !content)
        .await
        .map_err(failure)?;
    Ok(target)
}

async fn read(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
    uri: Uri,
) -> Reply {
    let relative = q.get("path").map(String::as_str);
    if uri.path().ends_with("/tree") {
        let root = root(&state, &path, &q).await?;
        if let Some(name) = relative {
            check_path(&root, name).await?
        }
        return Ok(Json(json!(
            service::list_project_files(&root, relative)
                .await
                .map_err(failure)?
        )));
    }
    let root = file_root(&state, &path, &q).await?;
    let target = file_target(
        &state,
        &path,
        &q,
        &root,
        relative.ok_or_else(invalid)?,
        FileUse::Content,
    )
    .await?;
    let file = service::UserFile::new(Some(&root), &target).map_err(failure)?;
    if uri.path().ends_with("/source") {
        let cursor = q
            .get("cursor")
            .map(|v| v.parse::<usize>())
            .transpose()
            .map_err(|_| invalid())?;
        return Ok(Json(json!(
            service::read_source_target(&target, &file.path, cursor)
                .await
                .map_err(failure)?
        )));
    }
    let value = tokio::task::spawn_blocking(move || {
        if uri.path().ends_with("/revision") {
            file.revision().map(|r| json!(r))
        } else {
            file.read().map(|r| json!(r))
        }
    })
    .await
    .map_err(|_| missing())?
    .map_err(failure)?;
    Ok(Json(value))
}
async fn save(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
    body: Input,
) -> Reply {
    let root = file_root(&state, &path, &q).await?;
    let Json(value) = body.map_err(|_| invalid())?;
    let input: service::SaveTextInput = serde_json::from_value(value).map_err(|_| invalid())?;
    let target = file_target(&state, &path, &q, &root, &input.path, FileUse::Content).await?;
    let file = service::UserFile::new(Some(&root), &target).map_err(failure)?;
    let saved = tokio::task::spawn_blocking(move || file.save(input))
        .await
        .map_err(|_| missing())?
        .map_err(failure)?;
    Ok(Json(json!(saved)))
}
async fn git(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
    uri: Uri,
) -> Reply {
    let root = root(&state, &path, &q).await?;
    let field = |key: &str| q.get(key).map(String::as_str);
    let repository = field("repository");
    let cursor = field("cursor");
    let value = match uri.path().rsplit('/').next() {
        Some("status") => {
            let [Ok(diff), Ok(paged), Ok(staged)] = ["includeDiff", "paged", "diffStaged"]
                .map(|key| field(key).map(str::parse::<bool>).transpose())
            else {
                return Err(invalid());
            };
            match (
                diff.unwrap_or(false),
                paged.unwrap_or(false),
                cursor,
                field("diffPath"),
                staged,
            ) {
                (false, true, cursor, None, None) => json!(
                    service::get_git_status_page(&root, repository, cursor)
                        .await
                        .map_err(failure)?
                ),
                (false, false, cursor, Some(path), Some(staged)) => json!(
                    service::get_git_file_page(&root, repository, path, staged, cursor)
                        .await
                        .map_err(failure)?
                ),
                (diff, false, None, None, None) => json!(
                    service::get_git_status(&root, repository, diff)
                        .await
                        .map_err(failure)?
                ),
                _ => return Err(invalid()),
            }
        }
        Some("worktrees") => json!(
            service::list_worktrees(&root, repository)
                .await
                .map_err(failure)?
        ),
        Some("history") => json!(
            service::get_git_history(&root, repository, cursor)
                .await
                .map_err(failure)?
        ),
        Some("commit-files") => json!(
            service::get_commit_files(&root, repository, field("sha").ok_or_else(invalid)?, cursor)
                .await
                .map_err(failure)?
        ),
        Some("commit-diff") => json!(
            service::get_commit_diff_page(
                &root,
                repository,
                field("sha").ok_or_else(invalid)?,
                field("path").ok_or_else(invalid)?,
                cursor
            )
            .await
            .map_err(failure)?
        ),
        _ => return Err(missing()),
    };
    Ok(Json(value))
}

pub fn writes(mut app: Router<App>, prefix: &str) -> Router<App> {
    for action in ["create", "rename", "delete"] {
        app = app.route(&format!("{prefix}/files/{action}"), post(edit));
    }
    app = app.route(
        &format!("{prefix}/git/commits"),
        post(change_git).layer(DefaultBodyLimit::max(mutations::GIT_BODY_LIMIT)),
    );
    for action in ["branches", "branch", "discard"] {
        app = app.route(&format!("{prefix}/git/{action}"), post(change_git));
    }
    for action in ["task-worktrees", "worktrees", "worktree"] {
        app = app.route(&format!("{prefix}/git/{action}"), post(worktree));
    }
    app.route(&format!("{prefix}/git/push"), post(push))
        .route(&format!("{prefix}/files/search/stop"), post(cancel_search))
}

fn file_error(e: WorkspaceError) -> Response {
    match e {
        WorkspaceError::Io(ref io)
            if matches!(
                io.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
            ) =>
        {
            failure(e)
        }
        WorkspaceError::Io(e) if e.kind() == io::ErrorKind::AlreadyExists => error(
            StatusCode::CONFLICT,
            "PROJECT_FILE_CONFLICT",
            "File already exists",
        ),
        WorkspaceError::InvalidPath => failure(e),
        _ => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "PROJECT_FILE_MUTATION_FAILED",
            "Project file mutation failed",
        ),
    }
}
async fn edit(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
    uri: Uri,
    body: Input,
) -> Reply {
    let Json(input) = body.map_err(|_| invalid())?;
    let root = root(&state, &path, &q).await?;
    let fields = input.as_object().ok_or_else(invalid)?;
    let name = input["name"]
        .as_str()
        .filter(|s| !s.eq_ignore_ascii_case(".git"));
    if uri.path().ends_with("/create") {
        let parent = match input.get("parentPath") {
            Some(Value::Null) => None,
            Some(Value::String(relative)) => {
                check_path(&root, relative).await?;
                Some(relative.as_str())
            }
            _ => return Err(invalid()),
        };
        if fields.len() != 3 {
            return Err(invalid());
        }
        let entry = service::create_project_file(
            &root,
            parent,
            name.ok_or_else(invalid)?,
            input["type"].as_str().ok_or_else(invalid)?,
        )
        .await
        .map_err(file_error)?;
        state.file_search.invalidate(&root);
        return Ok(Json(json!(entry)));
    }
    let relative = input["path"].as_str().ok_or_else(invalid)?;
    check_path(&root, relative).await?;
    let parent = relative.rsplit_once('/').map(|(parent, _)| parent);
    let mut result = if uri.path().ends_with("/rename") {
        if fields.len() != 2 {
            return Err(invalid());
        }
        json!(
            service::rename_project_file(&root, relative, name.ok_or_else(invalid)?)
                .await
                .map_err(file_error)?
        )
    } else {
        if fields.len() != 1 {
            return Err(invalid());
        }
        json!(
            service::delete_project_file(&root, relative)
                .await
                .map_err(file_error)?
        )
    };
    state.file_search.invalidate(&root);
    result["tree"] = json!(
        service::list_project_files(&root, parent)
            .await
            .map_err(file_error)?
    );
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GitMutation {
    expected_snapshot: String,
    repository: Option<String>,
    paths: Option<Vec<String>>,
    branch: Option<String>,
    action: Option<String>,
    message: Option<String>,
}

async fn change_git(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
    uri: Uri,
    body: Input,
) -> Result<Response, Response> {
    let Json(input) = body.map_err(|_| invalid())?;
    let request: GitMutation = serde_json::from_value(input).map_err(|_| invalid())?;
    let root = root(&state, &path, &q).await?;
    let repo = request.repository.as_deref();
    let snapshot = &request.expected_snapshot;
    let paths = request.paths.as_deref().unwrap_or_default();
    let _guard = service::git_lock(&root).await.map_err(failure)?;
    match uri.path().rsplit('/').next() {
        Some("branch" | "branches") => {
            let branch = request.branch.as_deref().ok_or_else(invalid)?;
            if uri.path().ends_with("/branch") {
                service::switch_branch(&root, repo, branch, snapshot).await
            } else {
                service::create_branch(&root, repo, branch, snapshot).await
            }
            .map_err(failure)?;
        }
        Some("discard") => {
            service::discard_changes(&root, repo, paths, snapshot)
                .await
                .map_err(failure)?;
        }
        Some("commits") => {
            let commit = service::commit_changes(
                &root,
                repo,
                paths,
                request.message.as_deref().ok_or_else(invalid)?,
                request.action.as_deref().ok_or_else(invalid)?,
                snapshot,
            )
            .await
            .map_err(failure)?;
            let history = service::get_git_history(&root, repo, None)
                .await
                .map_err(failure)?;
            let status = json!(
                service::get_git_status(&root, repo, false)
                    .await
                    .map_err(failure)?
            );
            let result = json!({"branch":commit.branch,"commitSha":commit.commit_sha,"message":commit.message,"indexSyncError":commit.index_sync_error,"pushError":commit.push_error,"pushStatus":commit.push_status,"history":history,"status":status});
            return Ok((StatusCode::CREATED, Json(result)).into_response());
        }
        _ => return Err(invalid()),
    }
    state.file_search.invalidate(&root);
    let status = service::get_git_status(&root, repo, false)
        .await
        .map_err(failure)?;
    Ok(Json(json!(status)).into_response())
}

async fn push(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
    body: Input,
) -> Reply {
    let Json(value) = body.map_err(|_| invalid())?;
    let request: service::PushMutationInput =
        serde_json::from_value(value).map_err(|_| invalid())?;
    let root = root(&state, &path, &q).await?;
    let result = request.execute(&root).await.map_err(|e| match e {
        WorkspaceError::InvalidPath => invalid(),
        WorkspaceError::SnapshotMismatch | WorkspaceError::GitMutationInProgress => failure(e),
        _ => error(
            StatusCode::BAD_GATEWAY,
            "GIT_PUSH_FAILED",
            "Git push failed",
        ),
    })?;
    Ok(Json(json!(result)))
}

async fn search_files(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let session = q
        .get("sessionId")
        .and_then(|s| service::search_session(id, s))
        .ok_or_else(invalid)?;
    let query = q.get("query").ok_or_else(invalid)?;
    let scope = tasks::workspace_scope(&state, id, q.get("rootPath").map(String::as_str)).await?;
    let path = scope["rootPath"].as_str().ok_or_else(invalid)?;
    let root = service::canonical_root(path).await.map_err(failure)?;
    if !catalog::allowed(&state, &root).await {
        return Err(invalid());
    }
    let page = state
        .file_search
        .search_page(
            &root,
            &codexly_service::project_root::root_id(path),
            query,
            &session,
            q.get("cursor").map(String::as_str),
        )
        .await
        .map_err(failure)?;
    // 缓存中的路径可能已被替换为符号链接，返回结果前重新检查。
    let mut data = Vec::with_capacity(page.data.len());
    for mut item in page.data {
        if item.name != ".DS_Store" && check_path(&root, &item.path).await.is_ok() {
            item.root_path = path.to_owned();
            data.push(item);
        }
    }
    let mut response = json!({"data":data});
    if let Some(cursor) = page.next_cursor {
        response["nextCursor"] = json!(cursor);
    }
    Ok(Json(response))
}

async fn cancel_search(State(state): State<App>, Path(path): Path<Params>, body: Input) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    let Json(value) = body.map_err(|_| invalid())?;
    let session = value["sessionId"]
        .as_str()
        .and_then(|s| service::search_session(id, s))
        .ok_or_else(invalid)?;
    tasks::workspace_scope(&state, id, value["rootPath"].as_str()).await?;
    state.file_search.cancel(&session);
    Ok(Json(json!({})))
}

async fn download(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
    req: Request,
) -> Result<Response, Response> {
    let root = file_root(&state, &path, &q).await?;
    let relative = q.get("path").ok_or_else(invalid)?;
    let file = file_target(&state, &path, &q, &root, relative, FileUse::Content).await?;
    let name = std::path::Path::new(relative)
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(invalid)?;
    let mut response = tower_http::services::ServeFile::new(file)
        .try_call(req)
        .await
        .map_err(|_| missing())?
        .into_response();
    let headers = response.headers_mut();
    headers.insert(
        "content-type",
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(
        "content-disposition",
        disposition("attachment", name).ok_or_else(invalid)?,
    );
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        "cache-control",
        HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}

async fn worktree(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
    uri: Uri,
    body: Input,
) -> Reply {
    let Json(input) = body.map_err(|_| invalid())?;
    let fields = input.as_object().ok_or_else(invalid)?;
    let root = root(&state, &path, &q).await?;
    let switching = uri.path().ends_with("/worktree");
    let _guard = service::git_lock(&root).await.map_err(failure)?;
    let worktree = if switching {
        if fields.len() != 1 {
            return Err(invalid());
        }
        let target = input["path"]
            .as_str()
            .filter(|s| std::path::Path::new(s).is_absolute())
            .ok_or_else(invalid)?;
        service::switch_worktree(&root, None, target)
            .await
            .map_err(|_| {
                error(
                    StatusCode::CONFLICT,
                    "GIT_WORKTREE_NOT_FOUND",
                    "Worktree unavailable",
                )
            })?
    } else {
        if fields.len() != 2 {
            return Err(invalid());
        }
        let branch = input["branch"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 1024)
            .ok_or_else(invalid)?;
        let snapshot = input["expectedSnapshot"].as_str().ok_or_else(invalid)?;
        // 从关联检出创建时，Git 会将新目录置于主检出下，必须在创建任何文件前校验主目录。
        let before = service::list_worktrees(&root, None)
            .await
            .map_err(failure)?;
        let main = before.worktrees.first().ok_or_else(invalid)?;
        if !catalog::allowed(&state, std::path::Path::new(&main.path)).await {
            return Err(invalid());
        }
        if before
            .worktrees
            .iter()
            .any(|tree| tree.branch.as_deref() == Some(branch))
        {
            return Err(error(
                StatusCode::CONFLICT,
                "GIT_WORKTREE_ALREADY_ACTIVE",
                "Branch already checked out",
            ));
        }
        service::create_worktree(&root, None, branch, snapshot)
            .await
            .map_err(|e| match e {
                WorkspaceError::InvalidBranch | WorkspaceError::InvalidPath => error(
                    StatusCode::BAD_REQUEST,
                    "GIT_BRANCH_INVALID",
                    "Invalid Git branch",
                ),
                WorkspaceError::SnapshotMismatch => failure(e),
                _ => error(
                    StatusCode::BAD_GATEWAY,
                    "GIT_WORKTREE_CREATE_FAILED",
                    "Could not create Git worktree",
                ),
            })?
    };
    if !catalog::allowed(&state, std::path::Path::new(&worktree.path)).await {
        return Err(invalid());
    }
    state.file_search.invalidate(&root);
    // 任务工作树仅改变执行目录，单独打开或切换工作树才注册项目。
    if uri.path().ends_with("/task-worktrees") {
        return Ok(Json(json!({"worktree":worktree})));
    }
    let project = state
        .catalog
        .add_project(vec![worktree.path.clone()])
        .await
        .map_err(|_| invalid())?;
    let page = state.catalog.project_page().await.map_err(|_| missing())?;
    let mut result = json!({"project":project,"projects":page,"worktree":worktree,"worktrees":service::list_worktrees(&root,None).await.map_err(failure)?});
    if !switching {
        result["status"] = json!(
            service::get_git_status(&root, None, false)
                .await
                .map_err(failure)?
        );
    }
    Ok(Json(result))
}

async fn capabilities(State(state): State<App>, Path(path): Path<Params>) -> Reply {
    let id = catalog::scope(&path).ok_or_else(missing)?;
    submissions::project(&state, id).await?;
    let (platform, apps) = service::platform_apps().await;
    Ok(Json(json!({"platform":platform,"apps":apps})))
}

pub async fn open(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
    body: Input,
) -> Reply {
    let Json(input) = body.map_err(|_| invalid())?;
    let app = input["appId"].as_str().ok_or_else(invalid)?;
    let root = file_root(&state, &path, &q).await?;
    if input
        .as_object()
        .is_none_or(|o| o.keys().any(|k| !matches!(k.as_str(), "appId" | "path")))
    {
        return Err(invalid());
    }
    let (_, apps) = service::platform_apps().await;
    let Some(application) = apps.iter().find(|item| item.id() == app) else {
        return Err(error(
            StatusCode::CONFLICT,
            "FILE_OPEN_APPLICATION_UNAVAILABLE",
            "Project open app is unavailable",
        ));
    };
    let file = match input.get("path") {
        Some(requested) => {
            file_target(
                &state,
                &path,
                &q,
                &root,
                requested.as_str().ok_or_else(invalid)?,
                if application.is_file_manager() {
                    FileUse::Reveal
                } else {
                    FileUse::Open
                },
            )
            .await?
        }
        None => root,
    };
    service::open_path(app, &file).await.map_err(|e| match e {
        WorkspaceError::Io(ref io) if io.kind() == io::ErrorKind::PermissionDenied => failure(e),
        _ => error(
            StatusCode::BAD_GATEWAY,
            "FILE_OPEN_APPLICATION_FAILED",
            "Application could not open the file or folder",
        ),
    })?;
    Ok(Json(input))
}

/// 从同一打开句柄嗅探类型并分段读取，避免重复打开或在响应前分配整份正文。
pub(super) async fn sniff(file: &mut tokio::fs::File, size: u64) -> io::Result<&'static str> {
    use tokio::io::AsyncReadExt;
    let mut header = [0u8; 16];
    let n = size.min(header.len() as u64) as usize;
    file.read_exact(&mut header[..n]).await?;
    Ok(service::media_type("", &header[..n]))
}

pub(super) async fn stream_file(
    mut file: tokio::fs::File,
    size: u64,
    headers: &axum::http::HeaderMap,
    etag: Option<&str>,
) -> Result<Response, Response> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let mut response = Response::builder()
        .header("accept-ranges", "bytes")
        .header("x-content-type-options", "nosniff");
    if let Some(tag) = etag {
        response = response.header("etag", tag);
        if headers
            .get("if-none-match")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| {
                s.split(',').any(|v| {
                    let v = v.trim();
                    v == "*" || v.trim_start_matches("W/") == tag.trim_start_matches("W/")
                })
            })
        {
            return response
                .status(StatusCode::NOT_MODIFIED)
                .body(axum::body::Body::empty())
                .map_err(|_| invalid());
        }
    }
    let (start, length) = if let Some(range) = headers.get("range") {
        let Some((start, end)) = range
            .to_str()
            .ok()
            .and_then(|s| service::byte_range(s, size))
        else {
            return response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header("content-range", format!("bytes */{size}"))
                .body(axum::body::Body::empty())
                .map_err(|_| invalid());
        };
        response = response
            .status(StatusCode::PARTIAL_CONTENT)
            .header("content-range", format!("bytes {start}-{end}/{size}"));
        (start, end - start + 1)
    } else {
        (0, size)
    };
    file.seek(io::SeekFrom::Start(start))
        .await
        .map_err(|_| missing())?;
    let body = axum::body::Body::from_stream(tokio_util::io::ReaderStream::new(file.take(length)));
    response
        .header("content-length", length)
        .body(body)
        .map_err(|_| invalid())
}

async fn preview(
    State(state): State<App>,
    Path(path): Path<Params>,
    Query(q): Query<Params>,
    uri: Uri,
    headers: axum::http::HeaderMap,
) -> Result<Response, Response> {
    let root = file_root(&state, &path, &q).await?;
    let pdf = uri.path().ends_with("/pdf");
    let unavailable = || {
        if pdf {
            error(
                StatusCode::NOT_FOUND,
                "PROJECT_PDF_NOT_FOUND",
                "Project PDF is unavailable",
            )
        } else {
            error(
                StatusCode::NOT_FOUND,
                "PROJECT_IMAGE_NOT_FOUND",
                "Project image is unavailable",
            )
        }
    };
    let path = file_target(
        &state,
        &path,
        &q,
        &root,
        q.get("path").ok_or_else(invalid)?,
        FileUse::Content,
    )
    .await
    .map_err(|_| unavailable())?;
    let mut file = tokio::fs::File::open(&path)
        .await
        .map_err(|_| unavailable())?;
    let metadata = file.metadata().await.map_err(|_| unavailable())?;
    if !metadata.is_file() {
        return Err(unavailable());
    }
    let size = metadata.len();
    let mime = sniff(&mut file, size).await.map_err(|_| unavailable())?;
    let supported = if pdf {
        mime == "application/pdf"
    } else {
        matches!(
            mime,
            "image/jpeg" | "image/png" | "image/webp" | "image/gif"
        )
    };
    if !supported {
        return Err(unavailable());
    }
    // 用文件修订信息作为弱验证器，缓存命中时不再读完整张图片计算哈希。
    let tag = (!pdf)
        .then(|| service::revision_of(&metadata).map(|r| format!("W/\"{r}\"")))
        .transpose()
        .map_err(failure)?;
    let mut response = stream_file(file, size, &headers, tag.as_deref()).await?;
    let h = response.headers_mut();
    h.insert("content-type", HeaderValue::from_static(mime));
    h.insert(
        "cache-control",
        HeaderValue::from_static(if pdf {
            "private, no-cache"
        } else {
            "private, max-age=60"
        }),
    );
    if pdf {
        h.insert(
            "content-disposition",
            disposition(
                "inline",
                path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("file.pdf"),
            )
            .ok_or_else(invalid)?,
        );
    }
    Ok(response)
}

pub fn disposition(kind: &str, name: &str) -> Option<HeaderValue> {
    let mut disposition = format!("{kind}; filename=\"download\"; filename*=UTF-8''");
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            disposition.push(b as char);
        } else {
            use std::fmt::Write;
            write!(disposition, "%{b:02X}").ok()?;
        }
    }
    HeaderValue::from_str(&disposition).ok()
}

#[cfg(test)]
#[tokio::test]
async fn reveal_missing_descendants_stops_at_authorized_directory() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    std::fs::create_dir(root.join("src")).unwrap();
    let path = "src/missing/branch/main.rs";
    assert_eq!(
        checked_target(&root, path, true).await.unwrap(),
        root.join("src")
    );
    assert!(checked_target(&root, path, false).await.is_err());
    for forbidden in [
        "src/missing/../secret",
        "src/missing/.git/HEAD",
        "src/missing//file",
    ] {
        assert!(checked_target(&root, forbidden, true).await.is_err());
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("missing", root.join("link")).unwrap();
        assert!(checked_target(&root, "link/dir/file", true).await.is_err());
    }
}
