pub(super) use codexly_service::acp_transport::Routed;
use codexly_service::acp_transport::{self, Outbound, reserve_frame};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, BufReader},
    sync::mpsc,
    time::{Instant, timeout},
};
use tokio_util::sync::CancellationToken;

use crate::infrastructure::{
    acp_runtime::valid_agent_engine,
    diagnostics::{self, DiagnosticLevel},
};

pub(super) const MAX_FRAME: usize = 8 * 1024 * 1024;
pub(super) const QUEUE_BYTES: usize = 16 * 1024 * 1024;
pub(super) const LANES: usize = 8;
const EVENT_QUEUE_STALL: Duration = Duration::from_secs(3);

pub(super) struct Transport {
    pub(super) core: Arc<acp_transport::Transport>,
    pub active_turns: Mutex<HashMap<String, (String, String, String)>>,
}

impl std::ops::Deref for Transport {
    type Target = acp_transport::Transport;
    fn deref(&self) -> &Self::Target {
        &self.core
    }
}

impl Transport {
    #[cfg(test)]
    pub fn new() -> (Arc<Self>, mpsc::Receiver<Outbound>) {
        Self::with_link(Arc::default())
    }
    pub fn with_link(
        link: Arc<codexly_service::acp_link::AcpLink>,
    ) -> (Arc<Self>, mpsc::Receiver<Outbound>) {
        let (core, receiver) = acp_transport::Transport::new(
            link,
            MAX_FRAME,
            QUEUE_BYTES,
            |failed, reason, pending| {
                let (level, event) = if failed {
                    (DiagnosticLevel::Error, "acp_host_transport_failed")
                } else {
                    (DiagnosticLevel::Info, "acp_host_transport_closed")
                };
                diagnostics::record(
                    level,
                    event,
                    Some(reason.to_owned()),
                    [("pendingRequests".to_owned(), json!(pending))].into(),
                );
            },
        );
        (
            Arc::new(Self {
                core,
                active_turns: Mutex::default(),
            }),
            receiver,
        )
    }

    pub async fn request_acp(
        &self,
        method: &str,
        scope: Option<Value>,
        params: Value,
        deadline: Instant,
    ) -> Result<Value, String> {
        let mut message = self
            .request(
                json!({"method":method,"scope":scope,"params":params}),
                deadline,
            )
            .await?;
        match message["error"].as_str() {
            Some(error) => Err(error.to_owned()),
            None => Ok(message["result"].take()),
        }
    }
}

pub(super) async fn writer_loop<W: AsyncWrite + Unpin>(
    writer: W,
    receiver: mpsc::Receiver<Outbound>,
    transport: Arc<Transport>,
) {
    acp_transport::writer_loop(writer, receiver, transport.core.clone()).await;
}

fn record_agent_diagnostic(value: &Value) -> Result<(), &'static str> {
    // 宿主事件通道只接收已知诊断类型与结构化字段。正文、错误原文和路径均没有入口。
    let event = match value["event"].as_str() {
        Some("acp_agent_process_exited") => "acp_agent_process_exited",
        Some("acp_agent_process_error") => "acp_agent_process_error",
        Some("acp_agent_stream_ended") => "acp_agent_stream_ended",
        Some("acp_agent_stream_error") => "acp_agent_stream_error",
        Some("acp_agent_start_failed") => "acp_agent_start_failed",
        Some("acp_agent_cleanup_failed") => "acp_agent_cleanup_failed",
        Some("acp_prompt_output_stalled") => "acp_prompt_output_stalled",
        Some("acp_prompt_connection_lost") => "acp_prompt_connection_lost",
        Some("acp_prompt_failed") => "acp_prompt_failed",
        _ => return Err("ACP host invalid diagnostic event"),
    };
    let phase = value["phase"]
        .as_str()
        .filter(|phase| matches!(*phase, "starting" | "running" | "cleanup"))
        .ok_or("ACP host invalid diagnostic phase")?;
    let level = match (event, phase) {
        ("acp_agent_process_exited", "cleanup") => DiagnosticLevel::Info,
        ("acp_agent_stream_ended" | "acp_prompt_output_stalled", _) => DiagnosticLevel::Warn,
        _ => DiagnosticLevel::Error,
    };
    let mut context = [("phase".to_owned(), json!(phase))]
        .into_iter()
        .collect::<std::collections::BTreeMap<_, _>>();
    for field in ["pid", "exitCode", "durationMs", "waitingForUser"] {
        if let Some(number) = value[field].as_i64() {
            // 诊断层会把以 Id 结尾的业务标识做匿名化，进程号单独保留。
            let key = if field == "pid" {
                "processNumber"
            } else {
                field
            };
            context.insert(key.to_owned(), json!(number));
        }
    }
    for (field, valid) in [
        ("provider", valid_agent_engine as fn(&str) -> bool),
        ("stream", |value| {
            matches!(value, "stdin" | "stdout" | "stderr")
        }),
        ("signal", |value| {
            value.starts_with("SIG")
                && value.len() <= 16
                && value
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        }),
        ("systemCode", |value| {
            value.len() <= 32
                && value
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        }),
        ("projectId", |value| value.len() <= 1024),
        ("taskId", |value| value.len() <= 1024),
        ("turnId", |value| value.len() <= 1024),
    ] {
        if let Some(text) = value[field].as_str().filter(|text| valid(text)) {
            context.insert(field.to_owned(), json!(text));
        }
    }
    diagnostics::record(level, event, None, context);
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn reader_persists_agent_exit_diagnostic_without_exposing_payload() {
    let capture = diagnostics::test_support::Capture::start();
    let (transport, _writer) = Transport::new();
    let (catalog, _receiver) = mpsc::channel(1);
    let data = b"{\"diagnostic\":{\"event\":\"acp_agent_process_exited\",\"phase\":\"running\",\"provider\":\"acp-codefree-o\",\"exitCode\":23,\"message\":\"private raw output\"}}\n";
    reader_loop(data.as_slice(), transport, catalog, vec![]).await;
    let records = capture.take();
    assert!(records.iter().any(|record| {
        record["event"] == "acp_agent_process_exited"
            && record["context"]["exitCode"] == 23
            && record["context"]["provider"] == "acp-codefree-o"
    }));
    assert!(!format!("{records:?}").contains("private raw output"));
}

async fn enqueue_event(
    sender: &mpsc::Sender<Routed>,
    frame: Routed,
    stopped: &CancellationToken,
) -> Result<(), &'static str> {
    let frame = match sender.try_send(frame) {
        Ok(()) => return Ok(()),
        Err(mpsc::error::TrySendError::Full(frame)) => frame,
        Err(mpsc::error::TrySendError::Closed(_)) => return Err("ACP host event consumer closed"),
    };
    // 事件突发时只保留一个已计入字节预算的待投递帧，通过管道背压等待队列短暂腾空。
    // 项目内的事件和快照依次交付，消费者持续停滞才结束传输，避免无限阻塞后续请求。
    tokio::select! {
        biased;
        _ = stopped.cancelled() => Err("ACP host stopped"),
        result = timeout(EVENT_QUEUE_STALL, sender.send(frame)) => match result {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err("ACP host event consumer closed"),
            Err(_) => Err("ACP host event queue stalled"),
        }
    }
}

pub(super) async fn reader_loop<R: AsyncRead + Unpin>(
    reader: R,
    transport: Arc<Transport>,
    catalog: mpsc::Sender<Routed>,
    lanes: Vec<mpsc::Sender<Routed>>,
) {
    let mut reader = BufReader::new(reader);
    let mut line = Vec::new();
    let result: Result<(), &'static str> = async {
        loop {
            let mut message = acp_transport::read_frame(&mut reader, &mut line, MAX_FRAME).await?;
            let size = line.len();
            // 向其他 Rust 进程交付原始帧，避免桌面形态转换后再被 Web 解释。
            if transport.link.dispatch(&mut message) {
                continue;
            }
            if let Some(diagnostic) = message.get("diagnostic") {
                if let Err(reason) = record_agent_diagnostic(diagnostic) {
                    diagnostics::record_error("acp_host_diagnostic_rejected", reason);
                }
            } else if message["catalogId"].as_u64().is_some() {
                catalog
                    .try_send(reserve_frame(message, size, &transport)?)
                    .map_err(|_| "ACP host inbound catalog queue unavailable")?;
            } else if message["id"].as_u64().is_some() && message["snapshotProjectId"].is_null() {
                transport.respond(message);
            } else if message["event"].is_object() || message["snapshotProjectId"].is_string() {
                let project = message["snapshotProjectId"]
                    .as_str()
                    .or_else(|| message["projectId"].as_str())
                    .ok_or("ACP host missing project identity")?;
                if project.len() > 1024
                    || ["taskId", "turnId"].iter().any(|key| {
                        message["event"][key]
                            .as_str()
                            .is_some_and(|id| id.len() > 1024)
                    })
                {
                    return Err("ACP host identity budget exceeded");
                }
                // 固定项目分片保留项目内事件/快照屏障，任务数增加不会创建更多后台任务。
                let lane = project.bytes().fold(0usize, |hash, b| {
                    hash.wrapping_mul(31).wrapping_add(b as usize)
                }) % lanes.len();
                if message["event"]["type"] == "turn.started" {
                    let event = &message["event"];
                    if let (Some(task), Some(turn)) =
                        (event["taskId"].as_str(), event["turnId"].as_str())
                    {
                        let mut active = transport
                            .active_turns
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        if active.len() >= 512 && !active.contains_key(task) {
                            return Err("ACP host active task capacity exceeded");
                        }
                        let engine = event["provider"]
                            .as_str()
                            .filter(|value| valid_agent_engine(value))
                            .unwrap_or("acp-unknown");
                        active.insert(
                            task.to_owned(),
                            (project.to_owned(), turn.to_owned(), engine.to_owned()),
                        );
                    }
                }
                let frame = reserve_frame(message, size, &transport)?;
                enqueue_event(&lanes[lane], frame, &transport.stopped).await?;
            } else {
                return Err("ACP host invalid stdout envelope");
            }
        }
    }
    .await;
    if let Err(reason) = result {
        transport.fail(reason);
    }
}
