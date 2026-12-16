use super::error::AppError;
use codexly_service::pets::{self, PetAssetRecord};
use serde::Serialize;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
#[derive(Serialize)]
pub struct PetCatalogResponse {
    data: Vec<PetAssetRecord>,
}

#[derive(Serialize)]
pub struct PetDownloadResponse {
    data: PetAssetRecord,
}

#[tauri::command]
pub async fn list_workbench_pets(app: AppHandle) -> Result<PetCatalogResponse, AppError> {
    let codex_home = legacy_pet_asset_home(&app)?;
    let data = pets::list(&codex_home).await;
    allow_asset_paths(&app, &data)?;
    Ok(PetCatalogResponse { data })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn download_workbench_pet(
    app: AppHandle,
    pet_id: String,
) -> Result<PetDownloadResponse, AppError> {
    let data = pets::ensure(&legacy_pet_asset_home(&app)?, &pet_id)
        .await
        .map_err(|_| AppError::PetAssetUnavailable)?;
    allow_asset_paths(&app, std::slice::from_ref(&data))?;
    Ok(PetDownloadResponse { data })
}

fn allow_asset_paths(app: &AppHandle, records: &[PetAssetRecord]) -> Result<(), AppError> {
    for path in records
        .iter()
        .filter_map(|record| record.asset_path.as_deref())
    {
        app.asset_protocol_scope()
            .allow_file(path)
            .map_err(|_| AppError::PetAssetUnavailable)?;
    }
    Ok(())
}

// 仅用于查找已有宠物资源，智能体指令经 ACP 应用设置管理。
fn legacy_pet_asset_home(app: &AppHandle) -> Result<PathBuf, AppError> {
    if let Some(path) = std::env::var_os("CODEX_HOME") {
        return Ok(path.into());
    }
    Ok(app
        .path()
        .home_dir()
        .map_err(|_| AppError::FilesystemRequestFailed)?
        .join(".codex"))
}
