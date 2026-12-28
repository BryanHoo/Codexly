use super::*;
use futures_util::{StreamExt, TryStreamExt, stream};
use sha2::{Digest, Sha512};
use std::time::Duration;
use tokio::{io::AsyncWriteExt, time::timeout};

mod ranges;

const DOWNLOAD: &str = "ACP_AGENT_INSTALL_FAILED:下载 Agent 安装包失败";
const INVALID: &str = "ACP_AGENT_INSTALL_FAILED:安装包校验失败";
const LIMIT: u64 = 512 * 1024 * 1024;

fn target() -> String {
    let os = if cfg!(target_os = "macos") {
        "darwin"
    } else {
        std::env::consts::OS
    };
    format!(
        "{os}-{}{}",
        std::env::consts::ARCH,
        if cfg!(target_env = "musl") {
            "-musl"
        } else {
            ""
        }
    )
}

#[cfg(unix)]
fn extract(archive: &Path, dir: &Path) -> io::Result<()> {
    use std::path::Component;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(fs::File::open(archive)?));
    let mut total = 0u64;
    for (i, file) in tar.entries()?.enumerate() {
        let mut file = file?;
        let name = file.path()?;
        let kind = file.header().entry_type();
        // 即便摘要正确也逐项检查包内容。只允许普通文件与目录，拒绝链接和重复覆盖。
        if i >= 16384
            || name.to_string_lossy().contains(['\\', ':'])
            || name
                .components()
                .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let path = dir.join(&name);
        if kind.is_dir() {
            fs::create_dir_all(path)?;
            continue;
        }
        total = total.saturating_add(file.size());
        if !kind.is_file() || total > 4 * LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        fs::create_dir_all(path.parent().ok_or(io::ErrorKind::InvalidData)?)?;
        let mut output = fs::File::create_new(path)?;
        if io::copy(&mut file, &mut output)? != file.size() {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
    }
    fs::remove_file(archive)
}

impl Catalog {
    pub(super) async fn binary(
        &self,
        engine: &str,
        entry: &Value,
        pending: &mut Option<tempfile::TempDir>,
    ) -> Result<install::Verification> {
        let dir = pending.as_ref().ok_or(INVALID)?.path();
        let spec = &entry["distribution"]["binary"][target()];
        let url = spec["archive"]
            .as_str()
            .filter(|s| s.starts_with("https://"))
            .ok_or(INVALID)?;
        let expected = spec["sha512"].as_str().ok_or(INVALID)?;
        let name = spec["cmd"]
            .as_str()
            .and_then(|s| s.strip_prefix("./"))
            .filter(|s| matches!(*s, "antigravity" | "agy.exe"))
            .ok_or(INVALID)?;
        let command = dir.join(name);
        let archive = dir.join("download.archive");
        let client = reqwest::Client::builder()
            .https_only(true)
            .read_timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| DOWNLOAD)?;
        self.report(engine, json!({"stage":"downloading","received":0}));
        let response = client
            .get(url)
            .send()
            .await
            .map_err(|_| DOWNLOAD)?
            .error_for_status()
            .map_err(|_| DOWNLOAD)?;
        let length = response.content_length();
        if length.is_some_and(|n| n > LIMIT) {
            return Err(INVALID);
        }
        let mut received = 0u64;
        let mut digest = Sha512::new();
        let mut file = tokio::fs::File::create_new(&archive)
            .await
            .map_err(|_| DOWNLOAD)?;
        let budget = (length.unwrap_or(0) / (48 * 1024)).clamp(1800, 7200);
        timeout(Duration::from_secs(budget), async {
            let started = tokio::time::Instant::now();
            let mut can_split = response
                .headers()
                .get("accept-ranges")
                .is_some_and(|v| v == "bytes");
            let mut chunks = response.bytes_stream().map_err(|_| DOWNLOAD).boxed();
            while let Some(chunk) = chunks.try_next().await? {
                received += chunk.len() as u64;
                if received > LIMIT {
                    return Err(INVALID);
                }
                digest.update(&chunk);
                file.write_all(&chunk).await.map_err(|_| DOWNLOAD)?;
                let mut progress = json!({"stage":"downloading","received":received});
                if let Some(total) = length {
                    progress["total"] = json!(total);
                }
                self.report(engine, progress);
                // 仅慢速大文件切换到分段下载。首段不受支持时继续使用原始响应。
                if can_split
                    && let Some(total) = length
                    && ranges::should_split(total, received, started.elapsed())
                {
                    can_split = false;
                    let mut parts = ranges::remaining(&client, url, received, total);
                    if let Some(Ok(first)) = parts.next().await {
                        chunks = stream::iter([Ok(first)])
                            .chain(parts)
                            .map_ok(Into::into)
                            .boxed();
                    }
                }
            }
            file.flush().await.map_err(|_| DOWNLOAD)
        })
        .await
        .map_err(|_| DOWNLOAD)??;
        drop(file);
        self.report(engine, json!({"stage":"verifying"}));
        if received == 0
            || length.is_some_and(|n| n != received)
            || codexly_service::encoding::encode_lower_hex(digest.finalize()) != expected
        {
            return Err(INVALID);
        }
        self.report(engine, json!({"stage":"extracting"}));
        let root = dir.to_owned();
        let staging = pending.take().ok_or(INVALID)?;
        // 解包任务持有修订目录，取消请求也不会在写入途中并发删除目录。
        let args = spec["args"].clone();
        Ok(spawn_blocking(move || {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                extract(&archive, &root).map_err(|_| INVALID)?;
                fs::set_permissions(&command, fs::Permissions::from_mode(0o700))
                    .map_err(|_| INVALID)?;
            }
            #[cfg(windows)]
            fs::rename(archive, &command).map_err(|_| INVALID)?;
            if !install::inside(&root, &command) {
                return Err(INVALID);
            }
            Ok((staging, json!({"command":command,"args":args})))
        }))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    #[test]
    fn extraction_rejects_links_and_accepts_regular_binaries() {
        for link in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let archive = root.path().join("download.archive");
            let output = GzEncoder::new(fs::File::create(&archive).unwrap(), Compression::fast());
            let mut tar = tar::Builder::new(output);
            let mut header = tar::Header::new_gnu();
            header.set_mode(0o700);
            if link {
                header.set_entry_type(tar::EntryType::Symlink);
                header.set_size(0);
                tar.append_link(&mut header, "antigravity", "../external")
                    .unwrap();
            } else {
                header.set_size(3);
                tar.append_data(&mut header, "antigravity", &b"agy"[..])
                    .unwrap();
            }
            tar.into_inner().unwrap().finish().unwrap();
            let result = extract(&archive, root.path());
            let binary = root.path().join("antigravity");
            if link {
                assert!(result.is_err());
                assert!(fs::symlink_metadata(binary).is_err());
            } else {
                result.unwrap();
                assert_eq!(fs::read(binary).unwrap(), b"agy");
            }
        }
    }
}
