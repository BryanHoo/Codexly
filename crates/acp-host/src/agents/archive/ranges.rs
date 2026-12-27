use super::{DOWNLOAD, INVALID, Result};
use futures_util::{Stream, StreamExt, stream};
use std::time::Duration;

const PART: usize = 1024 * 1024;

pub(super) fn should_split(total: u64, received: u64, elapsed: Duration) -> bool {
    elapsed.as_secs() >= 10
        && received / elapsed.as_secs() < 256 * 1024
        && total.saturating_sub(received) >= 16 * PART as u64
}

// 同时最多缓存六个 1 MiB 分段，按原顺序写入并计算整包摘要。取消安装时一起释放请求。
pub(super) fn remaining<'a>(
    client: &'a reqwest::Client,
    url: &'a str,
    offset: u64,
    total: u64,
) -> impl Stream<Item = Result<Vec<u8>>> + Unpin + 'a {
    stream::iter((offset..total).step_by(PART))
        .map(move |start| async move {
            let end = (start + PART as u64).min(total) - 1;
            match fetch(client, url, start, end, total).await {
                Err(DOWNLOAD) => fetch(client, url, start, end, total).await,
                result => result,
            }
        })
        .buffered(6)
}

async fn fetch(
    client: &reqwest::Client,
    url: &str,
    start: u64,
    end: u64,
    total: u64,
) -> Result<Vec<u8>> {
    let mut response = client
        .get(url)
        .header("range", format!("bytes={start}-{end}"))
        .send()
        .await
        .map_err(|_| DOWNLOAD)?;
    let expected = format!("bytes {start}-{end}/{total}");
    let size = end + 1 - start;
    if response.status() != reqwest::StatusCode::PARTIAL_CONTENT
        || response
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok())
            != Some(&expected)
        || response.content_length().is_some_and(|n| n != size)
    {
        return Err(INVALID);
    }
    let mut bytes = Vec::with_capacity(size as usize);
    while let Some(chunk) = response.chunk().await.map_err(|_| DOWNLOAD)? {
        if bytes.len() + chunk.len() > size as usize {
            return Err(INVALID);
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.len() != size as usize {
        return Err(DOWNLOAD);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
    };

    #[test]
    fn only_slow_transfers_with_a_large_remainder_are_split() {
        let mib = PART as u64;
        let elapsed = Duration::from_secs(10);
        assert!(should_split(17 * mib, mib, elapsed));
        assert!(!should_split(17 * mib, mib, Duration::ZERO));
        assert!(!should_split(20 * mib, 3 * mib, elapsed));
        assert!(!should_split(16 * mib, mib, elapsed));
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap()
    }

    #[tokio::test]
    async fn ranges_resume_at_the_exact_offset_and_emit_the_short_tail_last() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let total = PART as u64 + 10;
        let worker = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for _ in 0..2 {
                let (socket, _) = server.accept().unwrap();
                let range = BufReader::new(&socket)
                    .lines()
                    .map(|line| line.unwrap().to_ascii_lowercase())
                    .take_while(|line| !line.is_empty())
                    .find_map(|line| line.strip_prefix("range: bytes=").map(str::to_owned))
                    .unwrap();
                requests.push((range, socket));
            }
            // 先返回末尾 3 字节，校验写入顺序不依赖网络响应顺序。
            requests.sort_by_key(|(range, _)| range.starts_with("7-"));
            for (range, mut socket) in requests {
                let body = match range.as_str() {
                    "7-1048582" => vec![1; PART],
                    "1048583-1048585" => vec![2; 3],
                    _ => panic!("unexpected range {range}"),
                };
                write!(socket, "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {range}/{total}\r\nContent-Length: {}\r\n\r\n", body.len()).unwrap();
                socket.write_all(&body).unwrap();
            }
        });
        let client = client();
        let mut parts = remaining(&client, &url, 7, total);
        assert_eq!(parts.next().await.unwrap().unwrap(), vec![1; PART]);
        assert_eq!(parts.next().await.unwrap().unwrap(), [2; 3]);
        assert!(parts.next().await.is_none());
        worker.join().unwrap();
    }

    #[tokio::test]
    async fn rejects_ignored_or_inconsistent_ranges_before_writing() {
        for (status, range, body) in [
            ("200 OK", "1-2/3", "ab"),
            ("206 Partial Content", "0-1/3", "ab"),
            ("206 Partial Content", "1-2/4", "ab"),
            ("206 Partial Content", "1-2/3", "abc"),
        ] {
            let server = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", server.local_addr().unwrap());
            let worker = std::thread::spawn(move || {
                let (mut socket, _) = server.accept().unwrap();
                for line in BufReader::new(&socket).lines() {
                    if line.unwrap().is_empty() {
                        break;
                    }
                }
                write!(socket, "HTTP/1.1 {status}\r\nContent-Range: bytes {range}\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
            });
            assert_eq!(fetch(&client(), &url, 1, 2, 3).await, Err(INVALID));
            worker.join().unwrap();
        }
    }
}
