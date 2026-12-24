//! Web 更新和 ACP 安装共用下载源，测速只改变尝试顺序，不参与版本选择。
use std::time::Duration;

pub const REGISTRIES: [&str; 2] = [
    "https://registry.npmjs.org",
    "https://registry.npmmirror.com",
];
pub const APP_METADATA: &str = "/@bryanhu%2fcodexly";

pub async fn prefer_fastest(registries: &mut [String; 2], metadata: &str) {
    let Ok(client) = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Codexly")
        .timeout(Duration::from_secs(3))
        .build()
    else {
        return;
    };
    let probe = |index: usize| {
        let request = client.head(format!("{}{metadata}", registries[index]));
        async move { request.send().await.is_ok_and(|r| r.status().is_success()) }
    };
    let (first, second) = (probe(0), probe(1));
    tokio::pin!(first, second);
    // 镜像先失败时无需等待官方源。两边都拒绝 HEAD 也允许 npm 按原顺序安装。
    let mirror = tokio::select! {
        ok=&mut first=>!ok && second.await,
        ok=&mut second=>ok,
    };
    if mirror {
        registries.swap(0, 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
    };

    #[tokio::test]
    async fn only_a_successful_version_probe_can_promote_a_mirror() {
        for status in [200, 404] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let root = format!("http://{}", listener.local_addr().unwrap());
            let mut sources = [format!("{root}/npm"), format!("{root}/mirror")];
            let original = sources.clone();
            let serve = async {
                let mut mirror = None;
                let mut official = None;
                for _ in 0..2 {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut stream = BufReader::new(stream);
                    let mut line = String::new();
                    stream.read_line(&mut line).await.unwrap();
                    assert!(line.starts_with("HEAD /"));
                    assert!(line.ends_with("/@scope%2fpkg/1.2.3 HTTP/1.1\r\n"));
                    if line.starts_with("HEAD /mirror/") {
                        mirror = Some(stream);
                    } else {
                        official = Some(stream);
                    }
                }
                mirror
                    .unwrap()
                    .write_all(
                        format!("HTTP/1.1 {status} Test\r\nContent-Length: 0\r\n\r\n").as_bytes(),
                    )
                    .await
                    .unwrap();
                drop(official);
            };
            tokio::time::timeout(Duration::from_secs(5), async {
                tokio::join!(prefer_fastest(&mut sources, "/@scope%2fpkg/1.2.3"), serve);
            })
            .await
            .unwrap();
            assert_eq!(sources[0], original[usize::from(status == 200)]);
        }
    }
}
