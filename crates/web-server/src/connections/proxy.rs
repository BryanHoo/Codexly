use super::*;
use axum::{body::Body, extract::Path, http::header};
use futures_util::StreamExt;
use hyper_util::rt::TokioIo;
use reqwest::{Client, RequestBuilder};

fn unavailable() -> Response {
    error(
        StatusCode::BAD_GATEWAY,
        "CONNECTION_UNAVAILABLE",
        "Server unavailable",
    )
}

pub(super) fn duplicate() -> Response {
    error(
        StatusCode::CONFLICT,
        "CONNECTION_DUPLICATE",
        "Server already added",
    )
}

async fn client(state: &Server) -> Result<&Client, Response> {
    state
        .connections
        .client
        .get_or_try_init(|| async {
            // 只连接配置中的数字 IP。禁用系统代理、重定向和自动重发，避免密钥外送或重复提交。
            Client::builder()
                .http1_only()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .connect_timeout(Duration::from_secs(4))
                .read_timeout(Duration::from_secs(120))
                .pool_max_idle_per_host(4)
                .build()
                .map_err(|_| unavailable())
        })
        .await
}

pub(super) async fn pair(
    state: &Server,
    list: &List,
    address: SocketAddrV4,
    code: &str,
    expected: Option<Uuid>,
) -> Result<(Uuid, String), Response> {
    if code.is_empty() || code.len() > 512 {
        return Err(invalid());
    }
    let client = client(state).await?;
    let origin = format!("http://{address}");
    // 先确认目标支持单层直连再发送密码。改地址只允许重新配对同一服务，避免旧草稿写给其他主机。
    let probe = client
        .get(format!("{origin}/v1/access"))
        .header("x-codexly-direct", "1")
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .map_err(|_| unavailable())?;
    let Some(id) = probe
        .headers()
        .get(TARGET)
        .filter(|_| probe.status() == StatusCode::OK)
    else {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "CONNECTION_NOT_LAN",
            "A compatible LAN server is required",
        ));
    };
    if *id == identity(state).await? {
        return Err(error(
            StatusCode::CONFLICT,
            "CONNECTION_SELF",
            "Cannot add this server",
        ));
    }
    let id = Uuid::try_parse_ascii(id.as_bytes()).map_err(|_| unavailable())?;
    if let Some(expected) = expected {
        if expected != id {
            return Err(identity_changed());
        }
    } else if list.data.iter().any(|entry| entry.target == id) {
        return Err(duplicate());
    }
    let reply = client
        .post(format!("{origin}/v1/access/pair"))
        .header(TARGET, id.to_string())
        .header(header::ORIGIN, origin)
        .header(header::CONTENT_TYPE, "application/json")
        .body(json!({"code":code}).to_string())
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|_| unavailable())?;
    match reply.status() {
        StatusCode::OK => {}
        StatusCode::FORBIDDEN => {
            return Err(error(
                reply.status(),
                "PAIRING_FAILED",
                "Pairing request failed",
            ));
        }
        StatusCode::TOO_MANY_REQUESTS => {
            return Err(error(
                reply.status(),
                "PAIRING_RATE_LIMITED",
                "Pairing request failed",
            ));
        }
        StatusCode::CONFLICT => return Err(identity_changed()),
        _ => return Err(unavailable()),
    }
    let session = reply
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("codexly_session="))
        .and_then(|s| s.split(';').next())
        .filter(|s| valid_session(s))
        .ok_or_else(unavailable)?;
    Ok((id, session.to_owned()))
}

impl Entry {
    fn request(&self, client: &Client, method: Method, url: url::Url) -> RequestBuilder {
        client
            .request(method, url)
            .header(TARGET, self.target.to_string())
            .header(header::ORIGIN, format!("http://{}", self.address))
            .header(header::COOKIE, format!("codexly_session={}", self.session))
    }
}

pub(super) fn logout(state: &App, entry: Entry) {
    // 移除不等待离线主机。已签发的凭据立即从本机移除，并在目标仍在线时撤销对应会话。
    let state = state.clone();
    let Ok(url) = url::Url::parse(&format!("http://{}/v1/access/logout", entry.address)) else {
        return;
    };
    tokio::spawn(async move {
        let Ok(client) = client(&state).await else {
            return;
        };
        let _ = entry
            .request(client, Method::POST, url)
            .timeout(Duration::from_secs(4))
            .send()
            .await;
    });
}

fn allowed(method: &Method, path: &str, upgrade: bool) -> bool {
    if !matches!(
        *method,
        Method::GET | Method::POST | Method::PUT | Method::DELETE | Method::PATCH | Method::HEAD
    ) {
        return false;
    }
    if upgrade {
        return method == Method::GET
            && (matches!(
                path,
                "workbench/events"
                    | "scheduled-tasks/events"
                    | "acp/plans/events"
                    | "temporary/events"
            ) || path
                .strip_prefix("projects/")
                .and_then(|p| p.strip_suffix("/events"))
                .is_some_and(|id| !id.is_empty() && !id.contains('/')));
    }
    // 限定为工作台所需资源。连接管理、端口管理、授权、更新、诊断和系统打开操作没有转发入口。
    if path.ends_with("/open") {
        return false;
    }
    matches!(
        path,
        "projects"
            | "project-directories"
            | "acp/plans"
            | "tasks/completed/query"
            | "tasks/activity/acknowledge"
            | "scheduled-tasks/preview"
    ) || path.starts_with("projects/")
        || path.starts_with("temporary/")
        || path.starts_with("acp/plans/")
        || (method == Method::GET
            && (matches!(
                path,
                "access"
                    | "tasks/activity"
                    | "acp/registry"
                    | "models"
                    | "capabilities"
                    | "settings"
                    | "application-preferences"
                    | "host-files"
                    | "search/tasks"
            ) || path.starts_with("acp/agents/")))
        || (method == Method::POST
            && path.starts_with("acp/agents/")
            && path.ends_with("/config-cache"))
}

pub(super) async fn forward(
    State(state): State<App>,
    Path((id, _)): Path<(Uuid, String)>,
    mut req: Request,
) -> Result<Response, Response> {
    let uri = req.uri();
    let path = uri
        .path()
        .strip_prefix(&format!("/v1/connections/{id}/v1/"))
        .ok_or_else(missing)?;
    let upgrade = req.headers().contains_key(header::UPGRADE);
    if !allowed(req.method(), path, upgrade) || path.contains('\\') {
        return Err(missing());
    }
    let entry = {
        let list = entries(&state).await?.lock().await;
        list.data[list.index(id)?].clone()
    };
    if !entry.enabled {
        return Err(error(
            StatusCode::CONFLICT,
            "CONNECTION_DISABLED",
            "Server disconnected",
        ));
    }
    let mut url =
        url::Url::parse(&format!("http://{}/v1/{path}", entry.address)).map_err(|_| invalid())?;
    if url.path().strip_prefix("/v1/") != Some(path) {
        return Err(invalid());
    }
    url.set_query(uri.query());
    let mut request = entry.request(client(&state).await?, req.method().clone(), url);
    for key in [
        "accept",
        "content-type",
        "idempotency-key",
        "range",
        "if-none-match",
        "if-range",
    ] {
        if let Some(value) = req.headers().get(key) {
            request = request.header(key, value);
        }
    }
    let downstream = if upgrade {
        if !req
            .headers()
            .get(header::UPGRADE)
            .is_some_and(|h| h.as_bytes().eq_ignore_ascii_case(b"websocket"))
        {
            return Err(invalid());
        }
        request = request
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header(header::SEC_WEBSOCKET_VERSION, "13")
            .header(
                header::SEC_WEBSOCKET_KEY,
                req.headers()
                    .get(header::SEC_WEBSOCKET_KEY)
                    .ok_or_else(invalid)?,
            );
        Some(hyper::upgrade::on(&mut req))
    } else {
        if !matches!(*req.method(), Method::GET | Method::HEAD) {
            request = request.body(reqwest::Body::wrap_stream(
                req.into_body().into_data_stream(),
            ));
        }
        None
    };
    let remote = tokio::select! {
        biased;
        _ = entry.stop.cancelled() => return Err(unavailable()),
        reply = request.send() => reply.map_err(|_|unavailable())?,
    };
    let status = remote.status();
    if status.is_redirection() && status != StatusCode::NOT_MODIFIED {
        return Err(unavailable());
    }
    let mut response = Response::builder().status(status);
    if status == StatusCode::SWITCHING_PROTOCOLS {
        let downstream = downstream.ok_or_else(unavailable)?;
        let lease = state.activity.enter().ok_or_else(unavailable)?;
        let accept = remote
            .headers()
            .get(header::SEC_WEBSOCKET_ACCEPT)
            .ok_or_else(unavailable)?;
        let reply = response
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header(header::SEC_WEBSOCKET_ACCEPT, accept)
            .body(Body::empty())
            .map_err(|_| unavailable())?;
        // 原样保留帧、心跳和会话过期关闭码。任意一端离开就释放另一端，不发送停止业务的指令。
        tokio::spawn(async move {
            let _lease = lease;
            let relay = async {
                let (Ok(local), Ok(upstream)) = tokio::join!(downstream, remote.upgrade()) else {
                    return;
                };
                let (mut a, mut b) = tokio::io::split(TokioIo::new(local));
                let (mut c, mut d) = tokio::io::split(upstream);
                tokio::select! {
                    _ = tokio::io::copy(&mut a, &mut d) => {}
                    _ = tokio::io::copy(&mut c, &mut b) => {}
                }
            };
            tokio::select! {
                _ = entry.stop.cancelled() => {}
                _ = relay => {}
            }
        });
        return Ok(reply);
    }
    // 远端响应在浏览器中与本机同源，禁止透传 Cookie、跳转、可执行文档和脚本类型。
    for key in [
        "content-length",
        "content-range",
        "accept-ranges",
        "etag",
        "content-disposition",
        "x-codexly-file-access",
    ] {
        if let Some(value) = remote.headers().get(key) {
            response = response.header(key, value);
        }
    }
    let kind = remote
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let safe = matches!(
        kind.split(';').next(),
        Some(
            "application/json"
                | "application/pdf"
                | "text/plain"
                | "image/png"
                | "image/jpeg"
                | "image/webp"
                | "image/avif"
                | "image/gif"
                | "image/bmp"
        )
    );
    let response = response.header(
        header::CONTENT_TYPE,
        if safe {
            kind
        } else {
            "application/octet-stream"
        },
    );
    let stream = remote
        .bytes_stream()
        .take_until(entry.stop.cancelled_owned());
    response
        .body(Body::from_stream(stream))
        .map_err(|_| unavailable())
}
