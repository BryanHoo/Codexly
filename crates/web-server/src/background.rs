use super::*;
use axum::extract::Query;
use codexly_service::bing_wallpaper;

fn unavailable() -> Response {
    error(
        StatusCode::BAD_GATEWAY,
        "WORKBENCH_BACKGROUND_UNAVAILABLE",
        "Workbench background unavailable",
    )
}
pub async fn catalog() -> Result<Json<Value>, Response> {
    Ok(Json(json!(
        bing_wallpaper::list_wallpapers()
            .await
            .map_err(|_| unavailable())?
    )))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Options {
    day: String,
    #[serde(default)]
    thumbnail: bool,
}
pub async fn image(
    State(state): State<App>,
    params: Result<Query<Options>, axum::extract::rejection::QueryRejection>,
    req: Request,
) -> Result<Response, Response> {
    let Query(query) = params.map_err(|_| invalid())?;
    if !bing_wallpaper::is_valid_day(&query.day) {
        return Err(invalid());
    }
    let path = bing_wallpaper::cached_wallpaper(
        &state.config.application_directory.join("cache"),
        None,
        Some(&query.day),
        query.thumbnail,
    )
    .await
    .map_err(|_| unavailable())?;
    Ok(tower_http::services::ServeFile::new(path)
        .try_call(req)
        .await
        .map_err(|_| unavailable())?
        .into_response())
}
