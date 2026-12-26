use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::Value;

// 只把小段预览放入 ACP 帧。大范围、完整下载和旧宿主仍走文件流，不扩大帧和并发内存预算。
pub fn attachment_range(header: &str, size: u64) -> Option<(u64, u64)> {
    let (start, end) = super::byte_range(header, size)?;
    (end - start < 256 * 1024).then_some((start, end))
}

pub struct AttachmentRange {
    pub start: u64,
    pub end: u64,
    pub bytes: Vec<u8>,
    pub prefix: Vec<u8>,
}

impl AttachmentRange {
    // 两端按原请求重新计算闭区间，拒绝错页、越界、截短和未请求的内联响应。
    pub fn decode(part: &Value, header: &str, size: u64) -> Option<Self> {
        let (start, end) = attachment_range(header, size)?;
        let decode = |key: &str, length: u64| {
            let data = part[key].as_str()?;
            if data.len() as u64 != (length * 8).div_ceil(6) {
                return None;
            }
            URL_SAFE_NO_PAD.decode(data).ok()
        };
        if part["start"].as_u64()? != start {
            return None;
        }
        let bytes = decode("data", end - start + 1)?;
        let prefix = decode("prefix", size.min(12))?;
        if start < prefix.len() as u64 {
            let overlap = &prefix[start as usize..];
            if !bytes.starts_with(&overlap[..overlap.len().min(bytes.len())]) {
                return None;
            }
        }
        Some(Self {
            start,
            end,
            bytes,
            prefix,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_requested_range_and_original_signature() {
        let part = json!({"start":1,"data":"UERG","prefix":"JVBERi0"});
        let result = AttachmentRange::decode(&part, "bytes=1-3", 5).unwrap();
        assert_eq!(result.bytes, b"PDF");
        assert_eq!(result.prefix, b"%PDF-");
        for header in [
            "bytes=0-2",
            "bytes=1-4",
            "bytes=1-2",
            "bytes=5-",
            "bytes=1-3,4-",
        ] {
            assert!(AttachmentRange::decode(&part, header, 5).is_none());
        }
        let mut wrong = part;
        wrong["data"] = json!("YWJj");
        assert!(AttachmentRange::decode(&wrong, "bytes=1-3", 5).is_none());
        assert!(attachment_range("bytes=0-262144", 300000).is_none());
    }
}
