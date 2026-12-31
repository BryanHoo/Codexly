use super::*;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use std::io::{Cursor, Write};

fn webp(image: &DynamicImage, limit: usize) -> Option<Vec<u8>> {
    let mut encoded = Cursor::new(Vec::new());
    image.write_to(&mut encoded, ImageFormat::WebP).ok()?;
    (encoded.get_ref().len() <= limit).then(|| encoded.into_inner())
}

fn decode(
    source: impl std::io::BufRead + std::io::Seek,
    cancel: Option<&CancellationToken>,
    render: impl FnOnce(&DynamicImage, u32) -> Option<Vec<u8>>,
) -> Option<Vec<u8>> {
    // 多个会话可能同时提交超大截图，限制宿主内同时解码的数量，普通内联图片不经过此锁。
    static DECODE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = DECODE.lock().ok()?;
    // 解码可能等待别的会话释放像素预算，离开预览的请求无需继续解码。
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return None;
    }
    let mut decoder = ImageReader::new(source)
        .with_guessed_format()
        .ok()?
        .into_decoder()
        .ok()?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 32 * 1024 * 1024 {
        return None;
    }
    let orientation = decoder.orientation().ok()?;
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    render(&image, width.max(height))
}

pub(in crate::task::history) fn thumbnail(
    file: File,
    cancel: &CancellationToken,
) -> Option<Vec<u8>> {
    decode(
        std::io::BufReader::new(file),
        Some(cancel),
        |image, longest| {
            if longest <= 480 {
                webp(image, 1024 * 1024)
            } else {
                webp(&image.thumbnail(480, 480), 1024 * 1024)
            }
        },
    )
}

fn preview(data: &[u8], png: bool, limit: usize) -> Option<Vec<u8>> {
    decode(Cursor::new(data), None, |image, longest| {
        // 截图先保留原始分辨率。其余预览只缩小一次，不在上一档的缩略图上反复采样。
        if (png || longest <= 2048)
            && longest <= 16383
            && let Some(bytes) = webp(image, limit)
        {
            return Some(bytes);
        }
        for edge in [2048, 1280, 768, 384] {
            if longest <= edge {
                continue;
            }
            if let Some(bytes) = webp(&image.thumbnail(edge, edge), limit) {
                return Some(bytes);
            }
        }
        None
    })
}

pub(super) fn append(
    dir: &Path,
    images: &[Value],
    mut remaining: usize,
    retained: &mut Option<TempDir>,
    pending: &mut attachments::Pending,
    files: &mut Vec<Value>,
    blocks: &mut Vec<Value>,
) -> Option<()> {
    let mut budget = workspace::AttachmentBudget::default();
    let mut sources = Vec::new();
    let mut encoded = 0;
    // 固定源文件句柄和长度，先核算整个批次，再逐张解码，避免同时保留多张原图。
    for (index, image) in images.iter().enumerate() {
        let (source, size) = attachments::open(
            Path::new(absolute(&image["path"])?),
            workspace::max_content_bytes("image").ok()?,
        )?;
        budget.add("image", size as u64).ok()?;
        let mime = image["mediaType"].as_str()?;
        let ext = match mime {
            "image/jpeg" => "jpg",
            other => other.strip_prefix("image/")?,
        };
        let name = format!("image-{}.{ext}", index + 1);
        encoded += size.div_ceil(3) * 4;
        remaining = remaining.checked_sub(64)?;
        sources.push((source, size, mime, name, ext));
    }
    // 有超限风险才为原图副本预留链接字节；小图直接内联，不创建空目录。
    let mut links = Vec::new();
    if encoded > remaining {
        if retained.is_none() {
            *retained = Some(TempDir::new_in(dir).ok()?);
        }
        for (_, size, mime, name, ext) in &sources {
            let path = retained
                .as_ref()?
                .path()
                .join(format!("{}.{ext}", Uuid::new_v4()));
            let uri = reqwest::Url::from_file_path(&path).ok()?;
            let link = json!({"type":"resource_link","name":name,"uri":uri.as_str(),"mimeType":mime,"size":size});
            remaining = remaining.checked_sub(serde_json::to_vec(&link).ok()?.len() + 1)?;
            links.push((path, link));
        }
    }
    let mut links = links.into_iter();
    for (index, (source, size, mime, name, _)) in sources.into_iter().enumerate() {
        let link = links.next();
        let mut bytes = Vec::with_capacity(size);
        source.take(size as u64 + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() != size || workspace::media_type("", &bytes) != mime {
            return None;
        }
        files.push(pending.save(&name, "image", mime, &bytes)?);
        let limit = remaining / (images.len() - index) / 4 * 3;
        let small = encoded > remaining && size > limit;
        encoded -= size.div_ceil(3) * 4;
        let data = if small {
            preview(&bytes, mime == "image/png", limit)?
        } else {
            std::mem::take(&mut bytes)
        };
        let base64 = STANDARD.encode(data);
        remaining = remaining.checked_sub(base64.len())?;
        let mut block = json!({"type":"image","mimeType":if small { "image/webp" } else { mime }});
        // 直接移动可能达到数十 MiB 的编码结果，避免构造消息时再复制一份图片。
        block["data"] = Value::String(base64);
        blocks.push(block);
        if small {
            let (path, link) = link?;
            let mut copy = File::create_new(path).ok()?;
            copy.write_all(&bytes).ok()?;
            copy.sync_all().ok()?;
            blocks.push(link);
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_applies_camera_rotation_and_rejects_impossible_budget() {
        let mut data = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(40, 20)
            .write_to(&mut data, ImageFormat::Jpeg)
            .unwrap();
        let mut jpeg = data.into_inner();
        // APP1 内只有一条小端 EXIF 方向记录，值 6 表示顺时针旋转 90 度。
        let exif=b"\xff\xe1\x00\x22Exif\0\0II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
        jpeg.splice(2..2, exif.iter().copied());
        let bytes = preview(&jpeg, false, 4096).unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (20, 40));
        assert!(preview(&jpeg, false, 1).is_none());
    }

    #[test]
    fn preview_shrinks_to_budget_and_link_keeps_exact_original() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("screenshot.png");
        let mut seed = 1u32;
        let pixels = image::RgbImage::from_fn(512, 128, |_, _| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let [_, r, g, b] = seed.to_le_bytes();
            image::Rgb([r, g, b])
        });
        pixels.save(&path).unwrap();
        let raw = fs::read(&path).unwrap();
        let images = [json!({"path":path,"mediaType":"image/png"})];
        let mut retained = None;
        let mut pending = attachments::Pending::new(dir.path(), "task".into());
        let mut files = Vec::new();
        let mut blocks = Vec::new();
        let limit = 180_000;
        append(
            dir.path(),
            &images,
            limit,
            &mut retained,
            &mut pending,
            &mut files,
            &mut blocks,
        )
        .unwrap();
        assert!(serde_json::to_vec(&blocks).unwrap().len() <= limit);
        let [preview, link] = blocks.as_slice() else {
            panic!("缺少预览或原图链接")
        };
        assert_eq!(preview["type"], "image");
        assert_eq!(link["type"], "resource_link");
        let data = STANDARD.decode(preview["data"].as_str().unwrap()).unwrap();
        assert_eq!(preview["mimeType"], "image/webp");
        let decoded = image::load_from_memory(&data).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (384, 96));
        assert_eq!(link["size"], raw.len());
        assert_eq!(
            fs::read(
                reqwest::Url::parse(link["uri"].as_str().unwrap())
                    .unwrap()
                    .to_file_path()
                    .unwrap()
            )
            .unwrap(),
            raw
        );
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["mediaType"], "image/png");
        assert_eq!(files[0]["size"], raw.len());
    }
}
