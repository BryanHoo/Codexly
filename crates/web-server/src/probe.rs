//! 浏览器取消测试通过真实 HTTP 请求观察响应 future 是否已被释放。
use super::*;
use axum::extract::Path;
use std::collections::HashMap;
use tokio::sync::oneshot;
type Probes = Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>;

pub fn routes() -> Router<App> {
    Router::new()
        .route(
            "/__test__/prompt-optimization/{id}",
            get(read).post(wait).delete(remove),
        )
        .with_state(Probes::default())
}
async fn read(State(probes): State<Probes>, Path(id): Path<String>) -> Json<Value> {
    let probes = probes.lock().await;
    let probe = probes.get(&id);
    Json(
        json!({"entered":probe.is_some(),"disconnected":probe.is_some_and(oneshot::Sender::is_closed)}),
    )
}
async fn wait(State(probes): State<Probes>, Path(id): Path<String>, _: Json<Value>) -> Json<Value> {
    let (tx, rx) = oneshot::channel();
    probes.lock().await.insert(id, tx);
    let _ = rx.await;
    Json(json!({"text":"旧优化结果"}))
}
async fn remove(State(probes): State<Probes>, Path(id): Path<String>) -> Json<Value> {
    probes.lock().await.remove(&id);
    Json(json!({}))
}
