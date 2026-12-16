use super::*;
use axum::{extract::Path, http::HeaderMap};
use codexly_service::{encoding::encode_lower_hex, pets};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

fn home() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|p| p.join(".codex")))
}

fn tracks() -> Value {
    let idle: Vec<_> = [1680, 660, 660, 840, 840, 1920]
        .into_iter()
        .enumerate()
        .map(|(i, d)| json!({"spriteIndex":i,"durationMs":d}))
        .collect();
    let mut tracks = json!({"idle":{"fallback":"idle","frames":idle,"loopStart":0}});
    for (name, row, count, duration, last) in [
        ("failed", 5, 8, 140, 240),
        ("jumping", 4, 5, 140, 280),
        ("review", 8, 6, 150, 280),
        ("running-left", 2, 8, 120, 220),
        ("running-right", 1, 8, 120, 220),
        ("running", 7, 6, 120, 220),
        ("waiting", 6, 6, 150, 260),
        ("waving", 3, 4, 140, 280),
    ] {
        let frames:Vec<_>=(0..count*3).map(|i|json!({"spriteIndex":row*8+i%count,"durationMs":if i%count==count-1{last}else{duration}})).chain(idle.iter().cloned()).collect();
        tracks[name] = json!({"frames":frames,"loopStart":count*3,"fallback":"idle"});
    }
    for (alias, name) in [
        ("bounce", "jumping"),
        ("move_left", "running-left"),
        ("move_right", "running-right"),
        ("sad", "failed"),
        ("wave", "waving"),
    ] {
        tracks[alias] = tracks[name].clone();
    }
    tracks
}

fn descriptor(record: pets::PetAssetRecord, defaults: &Value) -> Value {
    // 内部记录含本地路径，Web 仅发布不可逆标识与渲染元数据。
    let mut animations = defaults.clone();
    for (name, spec) in record.animations.unwrap_or_default() {
        let duration = (1000.0 / spec.fps.unwrap_or(8.0)).round().max(1.0) as u64;
        let frames: Vec<_> = spec
            .frames
            .into_iter()
            .map(|i| json!({"spriteIndex":i,"durationMs":duration}))
            .collect();
        animations[name] = json!({"fallback":spec.fallback.as_deref().unwrap_or("idle"),"loopStart":spec.loops.unwrap_or(true).then_some(0),"frames":frames});
    }
    json!({"assetId":record.asset_id,"availability":record.availability,"animations":animations,"description":record.description.unwrap_or_default(),"displayName":record.display_name,"frame":record.frame.unwrap_or(pets::PetFrame{columns:8,height:208,rows:9,width:192}),"id":record.id,"source":record.source})
}

fn unavailable() -> Response {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "PET_CATALOG_UNAVAILABLE",
        "Pet catalog is unavailable",
    )
}
fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "PET_NOT_FOUND", "Pet not found")
}
pub async fn list() -> Result<Json<Value>, Response> {
    let defaults = tracks();
    let data: Vec<_> = pets::list(&home().ok_or_else(unavailable)?)
        .await
        .into_iter()
        .map(|record| descriptor(record, &defaults))
        .collect();
    Ok(Json(json!({"data":data})))
}

pub async fn download(body: Input) -> Result<Json<Value>, Response> {
    let Json(body) = body.map_err(|_| invalid())?;
    let id = body["petId"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .ok_or_else(invalid)?;
    if body != json!({"petId":id}) {
        return Err(invalid());
    }
    if id.starts_with("custom:") {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "PET_ASSET_INVALID",
            "Pet cannot be downloaded",
        ));
    }
    pets::ensure(&home().ok_or_else(unavailable)?, id)
        .await
        .map_err(|e| match e {
            pets::PetError::NotFound => not_found(),
            pets::PetError::Unavailable => error(
                StatusCode::BAD_GATEWAY,
                "PET_DOWNLOAD_FAILED",
                "Pet asset download failed",
            ),
        })?;
    Ok(Json(json!({"pets":list().await?.0})))
}

pub async fn asset(Path(id): Path<String>, headers: HeaderMap) -> Result<Response, Response> {
    if id.len() != 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(invalid());
    }
    let record = pets::list(&home().ok_or_else(unavailable)?)
        .await
        .into_iter()
        .find(|p| p.asset_id == id)
        .ok_or_else(not_found)?;
    let path = record.asset_path.ok_or_else(not_found)?;
    let mut bytes = Vec::new();
    const MAX: u64 = 16 * 1024 * 1024;
    tokio::fs::File::open(path)
        .await
        .map_err(|_| not_found())?
        .take(MAX + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| unavailable())?;
    if bytes.len() as u64 > MAX || pets::webp_dimensions(&bytes).is_none() {
        return Err(error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "PET_ASSET_INVALID",
            "Pet asset is invalid",
        ));
    }
    let etag = format!("\"{}\"", encode_lower_hex(Sha256::digest(&bytes)));
    let mut response = if headers
        .get("if-none-match")
        .is_some_and(|tag| tag == etag.as_str())
    {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        bytes.into_response()
    };
    let h = response.headers_mut();
    h.insert("content-type", HeaderValue::from_static("image/webp"));
    h.insert(
        "etag",
        HeaderValue::from_str(&etag).map_err(|_| unavailable())?,
    );
    h.insert(
        "cache-control",
        HeaderValue::from_static("private, no-cache"),
    );
    h.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    Ok(response)
}
