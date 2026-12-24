use super::*;
use tokio::{io::AsyncReadExt, process::ChildStdout};

fn snapshot(line: &[u8]) -> Option<Value> {
    let text = std::str::from_utf8(line.strip_prefix(b"CODEXLY_NPM_DOWNLOAD ")?).ok()?;
    if text == "idle" {
        return Some(json!({"stage":"installing"}));
    }
    let bytes = |s: &str| {
        if s.len() > 9 || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse::<u32>().ok().filter(|n| *n <= 512 * 1024 * 1024)
    };
    let (received, total) = text.split_once(' ')?;
    let (received, total) = (bytes(received)?, bytes(total)?);
    let mut progress = json!({"stage":"downloading","received":received});
    if total > 0 && received <= total {
        progress["total"] = json!(total);
    }
    Some(progress)
}

impl Catalog {
    pub(super) async fn npm_progress(&self, engine: &str, mut stdout: ChildStdout) {
        // npm 日志可能包含私有路径、非 UTF-8 或超长行。只解析完整的短消息，持续排空管道。
        let mut buffer = [0; 8192];
        let mut line = Vec::with_capacity(64);
        while let Ok(n) = stdout.read(&mut buffer).await {
            if n == 0 {
                break;
            }
            for part in buffer[..n].split_inclusive(|b| *b == b'\n') {
                let end = part.ends_with(b"\n");
                let len = (64 - line.len()).min(part.len());
                line.extend_from_slice(&part[..len]);
                if end {
                    if let Some(body) = line.strip_suffix(b"\n")
                        && let Some(progress) = snapshot(body.strip_suffix(b"\r").unwrap_or(body))
                    {
                        self.report(engine, progress);
                    }
                    line.clear();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_bounded_byte_counts_reach_progress() {
        for value in ["50 0", "50 49"] {
            assert_eq!(
                snapshot(format!("CODEXLY_NPM_DOWNLOAD {value}").as_bytes()),
                Some(json!({"stage":"downloading","received":50}))
            );
        }
        for value in [
            "+1 2",
            "1 2 token",
            "1 536870913",
            "536870913 0",
            "0000000000 1",
            "idle extra",
        ] {
            assert_eq!(
                snapshot(format!("CODEXLY_NPM_DOWNLOAD {value}").as_bytes()),
                None
            );
        }
    }
}
