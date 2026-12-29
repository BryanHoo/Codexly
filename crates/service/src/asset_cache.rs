use std::{
    io::{self, Write},
    path::Path,
    time::Duration,
};

pub(super) fn client() -> reqwest::Result<reqwest::Client> {
    let timeout = Duration::from_secs(15);
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .read_timeout(timeout)
        .user_agent("Codexly")
        .build()
}

pub(super) async fn write(path: &Path, bytes: Vec<u8>) -> io::Result<()> {
    let path = path.to_owned();
    // 先同步完整内容再原子替换，写入失败时仍可读取旧缓存。
    tokio::task::spawn_blocking(move || {
        crate::atomic_file::write_with(&path, |file| {
            file.write_all(&bytes)?;
            file.sync_all()
        })
    })
    .await
    .map_err(io::Error::other)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn concurrent_replacements_publish_one_complete_asset() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("asset");
        std::fs::write(&path, b"old").unwrap();
        let (first, second) =
            tokio::join!(write(&path, vec![1; 65536]), write(&path, vec![2; 65536]));
        first.unwrap();
        second.unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert!(bytes == vec![1; 65536] || bytes == vec![2; 65536]);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn asset_client_returns_redirect_without_following_it() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = socket.read(&mut [0; 1024]).await.unwrap();
            socket.write_all(b"HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
        });
        let response = client().unwrap().get(url).send().await.unwrap();
        server.await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::FOUND);
    }
}
