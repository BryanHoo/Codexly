//! 一个 App Server 进程可以同时持有多个线程。复用宿主的进程配额、任务租约和回收机制。
mod autonomous;
mod branches;
mod commands;
mod family;
mod interaction;
use app_server::subagents;
mod router;
mod session;
mod turn;
use super::*;
use codex::{Client, items::id};
use live::{Request, SessionCommand, SharedUpdates};
use router::{Inbox, Router};

struct Server {
    client: Client,
    router: Router,
    config: Value,
    provider: Option<String>,
}

struct Thread<'a> {
    server: &'a Server,
    inbox: Inbox,
    state: settings::Session<'static>,
    updates: SharedUpdates,
    family: family::Family,
    autonomous: Option<(String, turn::Stream)>,
}

pub(in crate::agents::connection) async fn run(
    child: &mut tokio::process::Child,
    record: &Value,
    action: Action<'_>,
    saved: &Value,
) -> Result<Value> {
    let (tx, mut replies) = mpsc::channel(256);
    let router = Router::new(tx);
    let route = router.clone();
    let client = timeout(
        Duration::from_secs(30),
        Client::connect(child, 64 * 1024 * 1024, move |msg, bytes| {
            route.dispatch(msg, bytes)
        }),
    )
    .await
    .map_err(|_| FAILED)??;
    let mut config = Value::Object(native::overrides(record)?);
    config["thread_unload_delay_secs"] = json!(0);
    let server = Server {
        client,
        router,
        config,
        provider: native::variable(record, "MODEL_PROVIDER"),
    };
    let exchange = async {
        match action {
            Action::Pool(process, host) => process.serve_native(host, &server).await,
            Action::Create(req) => server.create(req, saved).await,
            Action::Resume(req, replayable) => {
                *replayable = true;
                server.resume(req).await
            }
            _ => Err(FAILED),
        }
    };
    let write = async {
        while let Some(frame) = replies.recv().await {
            server.client.write(frame).await?;
        }
        Err(FAILED)
    };
    tokio::select! {biased;result=exchange=>result,result=write=>result}
}

impl Process {
    async fn serve_native(&mut self, host: &Host, server: &Server) -> Result<Value> {
        let group = &*self.group.clone();
        let scope = if group.binding.neutral() {
            Scope::Agent
        } else {
            Scope::Workspace
        };
        if !group.stop.is_cancelled() {
            group.remaining.set(63)
        }
        group.ready.send_replace(Some(Ok(scope)));
        let run = |job: Job| async move {
            let binding = job.binding.clone();
            let mut active = binding.id.clone();
            let shared = job.updates.clone();
            let cancelled = job.cancel().is_cancelled() || job.stop.is_cancelled();
            let result = async {
                if cancelled {
                    return Ok(Value::Null);
                }
                if let Some(Startup::Create(initial)) = job.initial {
                    let request = settings::Creation {
                        overrides: initial.overrides.each_ref().map(Option::as_ref),
                        host,
                        task: &initial.task,
                        previous: initial.previous.as_ref(),
                        cwd: &binding.cwd,
                        dir: &initial.dir,
                        key: &initial.key,
                        cancel: &initial.cancel,
                        change: initial.change.as_ref(),
                        include_state: initial.state,
                        roots: job.roots,
                        routes: group.routes.clone(),
                        bound: &mut None,
                        live: Some(Box::new(live::Opening {
                            active_id: &mut active,
                            observer: job.observer,
                            stop: job.stop,
                            updates: job.updates,
                            commands: job.requests,
                            reply: initial.reply,
                        })),
                    };
                    return server.create(request, &binding.saved).await;
                }
                if let Some(Startup::Fork(fork)) = job.initial {
                    let opened = server.fork(&fork, &binding.cwd, job.roots).await?;
                    let child = id(&opened["thread"]["id"])?;
                    group.routes.open(child, &job.updates)?;
                    active = child.to_owned();
                    // fork 已取得写权，直接复用返回的线程。后续设置探测失败也要交还已创建的 ID，
                    // 让任务层保留可恢复的分支，不会因一次重试在 Codex 创建第二个线程。
                    let ready = async {
                        let mut inbox = server.router.attach(child)?;
                        let configure = async {
                            let mut state =
                                settings::app_server::open(&server.client, &binding.cwd).await?;
                            state.adopt(&opened).await?;
                            if state.values()?["mode"] != fork.mode {
                                return Err(FAILED);
                            }
                            Ok(state)
                        };
                        let Ok(state) = configure.await else {
                            // 只退订这个已确认归属的子线程。等 closed 后再开放恢复，避免误伤同进程的源线程。
                            inbox.close(&server.client).await?;
                            return Ok(None);
                        };
                        server
                            .attached(inbox, state, job.updates, job.observer, &binding.cwd)
                            .await
                            .map(Some)
                    }
                    .await;
                    let _ = fork
                        .reply
                        .send((child.to_owned(), matches!(ready, Ok(Some(_)))));
                    let Some(mut session) = ready? else {
                        return Ok(Value::Null);
                    };
                    return tokio::select! {
                        biased;
                        _=job.stop.cancelled()=>Err(FAILED),
                        result=session.serve(job.requests)=>result,
                    };
                }
                let state = job.updates.lock().map_err(|_| FAILED)?.state.clone();
                let request = settings::Resume {
                    mismatch: &state.mismatch,
                    overrides: [None; 2],
                    roots: job.roots,
                    id: &binding.id,
                    cwd: &binding.cwd,
                    frozen: None,
                    values: job.values.as_ref(),
                    change: None,
                    observer: job.observer,
                    updates: job.updates,
                    include_state: false,
                    live: Some((group, job.requests)),
                };
                tokio::select! {
                    biased;
                    _=job.stop.cancelled()=>Err(FAILED),
                    result=server.resume(request)=>result,
                }
            }
            .await;
            group.routes.finish(&active);
            let mismatched = shared
                .lock()
                .is_ok_and(|u| u.state.mismatch.get().is_some());
            let abandoned = match result {
                Ok(_) | Err(EXTERNAL_WRITER | settings::MISSING) => None,
                _ if mismatched => None,
                _ if active.is_empty() => {
                    group.remaining.set(0);
                    None
                }
                _ => Some(active),
            };
            (job.finished, abandoned)
        };
        let preview = |request: Preview| async move {
            if !request.reply.is_closed() {
                let mut patch = None;
                let req = settings::Request::preview(
                    host,
                    &request.cwd,
                    &request.params,
                    &mut patch,
                    None,
                );
                let result =
                    settings::app_server::run(&server.client, req, &group.binding.saved).await;
                let _ = request.reply.send(result);
            }
        };
        self.drive(host, scope, server.client.stopped.cancelled(), run, preview)
            .await
    }
}
