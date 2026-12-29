use std::time::{Duration, Instant};

use futures_util::StreamExt;
use jiff::{Timestamp, civil::Date};
use reqwest::{Client, Response, Url, header};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

#[derive(Debug, thiserror::Error)]
#[error("Workbench background unavailable")]
pub struct WallpaperUnavailable;

use super::scheduled_tasks::EAST_EIGHT_OFFSET;

const ORIGIN: &str = "https://www.bing.com";
pub const MAX_WALLPAPER_BYTES: usize = 20 * 1_024 * 1_024;
static CATALOG: Mutex<Option<CachedCatalog>> = Mutex::const_new(None);

struct CachedCatalog {
    day: Date,
    loaded_at: Instant,
    images: Vec<BingWallpaper>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BingWallpaper {
    pub day: String,
    pub title: String,
    pub copyright: String,
    #[serde(skip)]
    pub image_base: String,
}

#[derive(Deserialize)]
struct Archive {
    images: Vec<ArchiveImage>,
}

#[derive(Deserialize)]
struct ArchiveImage {
    startdate: String,
    urlbase: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    copyright: String,
}

pub fn is_valid_day(day: &str) -> bool {
    day.len() == 10 && Date::strptime("%Y-%m-%d", day).is_ok_and(|date| date.to_string() == day)
}

fn parse_archive(bytes: &[u8]) -> Result<Vec<BingWallpaper>, WallpaperUnavailable> {
    let archive: Archive = serde_json::from_slice(bytes).map_err(|_| WallpaperUnavailable)?;
    Ok(archive
        .images
        .into_iter()
        .filter_map(|image| {
            let date = Date::strptime("%Y%m%d", &image.startdate).ok()?;
            if image.startdate.len() != 8
                || !image.urlbase.starts_with("/th?id=OHR.")
                || image.urlbase.len() > 2048
            {
                return None;
            }
            let url = Url::parse(ORIGIN).ok()?.join(&image.urlbase).ok()?;
            if !is_bing_image_url(&url) || url.query_pairs().count() != 1 {
                return None;
            }
            Some(BingWallpaper {
                day: date.to_string(),
                title: image.title.chars().take(256).collect(),
                copyright: image.copyright.chars().take(1024).collect(),
                image_base: url.to_string(),
            })
        })
        .collect())
}

fn merge_archives(mut images: Vec<BingWallpaper>, older: Vec<BingWallpaper>) -> Vec<BingWallpaper> {
    images.extend(older);
    images.sort_by(|left, right| right.day.cmp(&left.day));
    images.dedup_by(|left, right| left.day == right.day);
    images.truncate(9);
    images
}

pub async fn list_wallpapers() -> Result<Vec<BingWallpaper>, WallpaperUnavailable> {
    let mut cached = CATALOG.lock().await;
    // 固定按东八区换日，避免宿主设置影响壁纸缓存。
    let today = Timestamp::now()
        .to_zoned(EAST_EIGHT_OFFSET.to_time_zone())
        .date();
    if let Some(catalog) = cached.as_ref()
        && catalog.day == today
        && catalog.loaded_at.elapsed() < Duration::from_secs(3600)
    {
        return Ok(catalog.images.clone());
    }
    // Bing 单次最多返回八张；第二页补齐第九天，并按真实日期去重，避免 idx 截断造成重复。
    let client = http_client()?;
    let (recent, older) = tokio::join!(fetch_archive(&client, 0, 8), fetch_archive(&client, 7, 2));
    let images = merge_archives(recent?, older.unwrap_or_default());
    if images.is_empty() {
        return Err(WallpaperUnavailable);
    }
    *cached = Some(CachedCatalog {
        day: today,
        loaded_at: Instant::now(),
        images: images.clone(),
    });
    Ok(images)
}

fn http_client() -> Result<Client, WallpaperUnavailable> {
    crate::asset_cache::client().map_err(|_| WallpaperUnavailable)
}

async fn fetch_archive(
    client: &Client,
    index: u8,
    count: u8,
) -> Result<Vec<BingWallpaper>, WallpaperUnavailable> {
    let url = format!("{ORIGIN}/HPImageArchive.aspx?format=js&idx={index}&n={count}&mkt=zh-CN");
    let response = client
        .get(&url)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| WallpaperUnavailable)?;
    if !response.status().is_success()
        || response.url().as_str() != url
        || !has_content_type(&response, "application/json")
    {
        return Err(WallpaperUnavailable);
    }
    parse_archive(&read_bounded_body(response, 64 * 1024).await?)
}

fn image_request(
    image_base: &str,
    thumbnail: bool,
) -> Result<reqwest::RequestBuilder, WallpaperUnavailable> {
    let client = http_client()?;
    let request = if thumbnail {
        // 并非每张壁纸都提供 480x270 文件，使用固定图片端点的缩放参数生成真实缩略图。
        client.get(format!("{image_base}_1920x1080.jpg&w=480&h=270&c=7&rs=1"))
    } else {
        // 原图在慢速网络下可能持续传输数十秒。只延长总时限，连续 15 秒无数据仍释放下载槽。
        client
            .get(format!("{image_base}_UHD.jpg"))
            .timeout(Duration::from_secs(60))
    };
    Ok(request.header(header::ACCEPT, "image/jpeg"))
}

pub async fn fetch_image(
    image: &BingWallpaper,
    thumbnail: bool,
) -> Result<Vec<u8>, WallpaperUnavailable> {
    let response = image_request(&image.image_base, thumbnail)?
        .send()
        .await
        .map_err(|_| WallpaperUnavailable)?;
    if !response.status().is_success()
        || !is_bing_image_url(response.url())
        || !has_content_type(&response, "image/jpeg")
    {
        return Err(WallpaperUnavailable);
    }
    let bytes = read_bounded_body(
        response,
        if thumbnail {
            2 * 1024 * 1024
        } else {
            MAX_WALLPAPER_BYTES
        },
    )
    .await?;
    if !is_jpeg(&bytes) {
        return Err(WallpaperUnavailable);
    }
    Ok(bytes)
}

fn is_bing_image_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("www.bing.com")
        && url.port().is_none()
        && url.path() == "/th"
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn has_content_type(response: &Response, expected: &str) -> bool {
    response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().starts_with(expected))
}

async fn read_bounded_body(
    response: Response,
    limit: usize,
) -> Result<Vec<u8>, WallpaperUnavailable> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(WallpaperUnavailable);
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| WallpaperUnavailable)?;
        if bytes.len() + chunk.len() > limit {
            return Err(WallpaperUnavailable);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub fn is_jpeg(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0xff, 0xd8, 0xff])
}

#[cfg(test)]
mod archive_tests {
    use super::*;

    #[test]
    fn archive_should_reject_invalid_dates_and_foreign_image_endpoints() {
        let images = parse_archive(br#"{"images":[{"startdate":"20260909","urlbase":"/th?id=OHR.Test","title":"Test"},{"startdate":"20260230","urlbase":"/th?id=OHR.Invalid"},{"startdate":"20260908","urlbase":"https://evil.test/th?id=OHR.Invalid"}]}"#).unwrap();
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].day, "2026-09-09");
    }

    #[test]
    fn archive_pages_should_return_nine_unique_days_in_descending_order() {
        let images: Vec<_> = (1..=12)
            .map(|day| BingWallpaper {
                day: format!("2026-09-{day:02}"),
                title: String::new(),
                copyright: String::new(),
                image_base: String::new(),
            })
            .collect();
        let merged = merge_archives(images.clone(), images);
        assert_eq!(merged.len(), 9);
        assert_eq!(merged.first().unwrap().day, "2026-09-12");
        assert_eq!(merged.last().unwrap().day, "2026-09-04");
    }

    #[tokio::test]
    async fn original_download_allows_slow_progress_but_times_out_when_stalled() {
        use tokio::{io::AsyncWriteExt, net::TcpListener, time};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/th?id=OHR.Test", listener.local_addr().unwrap());
        let (response, mut socket) =
            tokio::join!(image_request(&base, false).unwrap().send(), async {
                let (mut socket, _) = listener.accept().await.unwrap();
                let _ = socket.read(&mut [0; 1024]).await.unwrap();
                socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n")
                    .await
                    .unwrap();
                socket
            });
        let mut body = response.unwrap().bytes_stream();
        // 只在分块之间推进虚拟时间，让本地 TCP 读写按真实就绪事件进行。
        for _ in 0..4 {
            time::pause();
            time::advance(Duration::from_secs(10)).await;
            time::resume();
            socket.write_all(b"x").await.unwrap();
            assert_eq!(body.next().await.unwrap().unwrap().as_ref(), b"x");
        }
        time::pause();
        let stalled = time::timeout(Duration::from_secs(16), body.next())
            .await
            .unwrap();
        assert!(stalled.unwrap().unwrap_err().is_timeout());
    }

    #[tokio::test]
    #[ignore = "requires Bing network access"]
    async fn bing_should_fetch_real_history_thumbnail_and_original() {
        let images = list_wallpapers().await.unwrap();
        assert_eq!(images.len(), 9);
        for thumbnail in [true, false] {
            eprintln!("Downloading Bing image: thumbnail={thumbnail}");
            let bytes = fetch_image(images.last().unwrap(), thumbnail)
                .await
                .unwrap();
            assert!(is_jpeg(&bytes));
        }
    }
}

use std::path::{Path, PathBuf};
use tokio::{fs, io::AsyncReadExt, sync::Semaphore};

static DOWNLOAD_SLOTS: Semaphore = Semaphore::const_new(3);
static CACHE_WRITE_LOCK: Mutex<()> = Mutex::const_new(());

pub async fn cached_wallpaper(
    base: &Path,
    pinned_day: Option<&str>,
    day: Option<&str>,
    thumbnail: bool,
) -> Result<PathBuf, WallpaperUnavailable> {
    if day.is_some_and(|day| !is_valid_day(day)) {
        return Err(WallpaperUnavailable);
    }
    let root = base
        .join("workbench-background/bing-v2")
        .join(if thumbnail { "thumbnails" } else { "originals" });
    fs::create_dir_all(&root)
        .await
        .map_err(|_| WallpaperUnavailable)?;
    // 固定日期优先读取缓存，即使图片已移出 Bing 九日列表或当前离线也能继续使用。
    if let Some(day) = day
        && let Some(asset) =
            validated_cache_path(&root, &root.join(format!("bing-{day}.jpg"))).await
    {
        return Ok(asset);
    }
    let images = match list_wallpapers().await {
        Ok(images) => images,
        Err(error) => {
            // 自动模式在离线重启时继续使用最近缓存，不因目录请求失败退回空白背景。
            if day.is_none()
                && let Some(asset) = latest_cached_wallpaper(&root).await
            {
                return Ok(asset);
            }
            return Err(error);
        }
    };
    let image = match day {
        Some(day) => images.iter().find(|image| image.day == day),
        None => images.first(),
    }
    .ok_or(WallpaperUnavailable)?;
    let destination = root.join(format!("bing-{}.jpg", image.day));
    if let Some(asset) = validated_cache_path(&root, &destination).await {
        return Ok(asset);
    }
    let _slot = DOWNLOAD_SLOTS
        .acquire()
        .await
        .map_err(|_| WallpaperUnavailable)?;
    let bytes = fetch_image(image, thumbnail).await?;
    let _guard = CACHE_WRITE_LOCK.lock().await;
    if let Some(asset) = validated_cache_path(&root, &destination).await {
        return Ok(asset);
    }
    crate::asset_cache::write(&destination, bytes)
        .await
        .map_err(|_| WallpaperUnavailable)?;
    let pinned = pinned_day.map(|day| root.join(format!("bing-{day}.jpg")));
    cleanup_old_cache_files(&root, pinned.as_deref().unwrap_or(&destination)).await;
    validated_cache_path(&root, &destination)
        .await
        .ok_or(WallpaperUnavailable)
}

async fn validated_cache_path(root: &Path, path: &Path) -> Option<PathBuf> {
    let metadata = fs::metadata(path).await.ok()?;
    if !metadata.is_file() || !(4..=MAX_WALLPAPER_BYTES as u64).contains(&metadata.len()) {
        return None;
    }
    let mut file = fs::File::open(path).await.ok()?;
    let mut signature = [0_u8; 3];
    file.read_exact(&mut signature).await.ok()?;
    if !is_jpeg(&signature) {
        return None;
    }
    let canonical_root = fs::canonicalize(root).await.ok()?;
    let canonical_path = fs::canonicalize(path).await.ok()?;
    canonical_path
        .starts_with(canonical_root)
        .then_some(canonical_path)
}

async fn cleanup_old_cache_files(root: &Path, current: &Path) {
    let Ok(mut entries) = fs::read_dir(root).await else {
        return;
    };
    let mut files = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) == Some("jpg") {
            files.push(path);
        }
    }
    files.sort_by(|left, right| right.cmp(left));
    // 每种尺寸只保留最近九天与固定选择，避免预览图库时删除当前使用的历史壁纸。
    for path in files.into_iter().skip(9) {
        if path != current {
            let _ = fs::remove_file(path).await;
        }
    }
}

async fn latest_cached_wallpaper(root: &Path) -> Option<PathBuf> {
    let mut entries = fs::read_dir(root).await.ok()?;
    let mut files = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path
            .file_stem()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix("bing-"))
            .is_some_and(is_valid_day)
            && path.extension().and_then(|extension| extension.to_str()) == Some("jpg")
        {
            files.push(path);
        }
    }
    files.sort_by(|left, right| right.cmp(left));
    for path in files {
        if let Some(path) = validated_cache_path(root, &path).await {
            return Some(path);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn offline_fallback_should_skip_corrupt_images_and_pick_latest_valid_day() {
        let root =
            std::env::temp_dir().join(format!("codeagent-bing-offline-{}", std::process::id()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        tokio::fs::write(root.join("bing-2026-09-09.jpg"), b"invalid")
            .await
            .unwrap();
        let valid = root.join("bing-2026-09-08.jpg");
        tokio::fs::write(&valid, [0xff, 0xd8, 0xff, 0xd9])
            .await
            .unwrap();
        assert_eq!(
            super::latest_cached_wallpaper(&root).await,
            Some(tokio::fs::canonicalize(valid).await.unwrap())
        );
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
    #[tokio::test]
    async fn history_cache_should_keep_recent_days_and_current_selection() {
        let root = std::env::temp_dir().join(format!("codeagent-bing-test-{}", std::process::id()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        for day in 1..=12 {
            tokio::fs::write(
                root.join(format!("bing-2026-09-{day:02}.jpg")),
                [0xff, 0xd8, 0xff],
            )
            .await
            .unwrap();
        }
        let current = root.join("bing-2026-09-01.jpg");
        super::cleanup_old_cache_files(&root, &current).await;
        assert!(root.join("bing-2026-09-12.jpg").exists());
        assert!(current.exists());
        assert!(!root.join("bing-2026-09-02.jpg").exists());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[test]
    fn cache_key_should_reject_invalid_dates_and_paths() {
        assert!(super::is_valid_day("2026-09-09"));
        assert!(!super::is_valid_day("2026-02-30"));
        assert!(!super::is_valid_day("../../escape"));
    }
}
