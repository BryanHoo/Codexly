use crate::application::error::AppError;
use std::path::PathBuf;
use tauri::AppHandle;
#[cfg(not(debug_assertions))]
use tauri::Manager;

/// 安装资源只读直用；开发模式使用同一构建产物，绝不回退到用户目录或 PATH。
pub(crate) fn root(app: &AppHandle) -> Result<PathBuf, AppError> {
    #[cfg(debug_assertions)]
    {
        let _ = app;
        Ok(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/runtime"))
    }
    #[cfg(not(debug_assertions))]
    {
        app.path()
            .resource_dir()
            .map(|path| path.join("runtime"))
            .map_err(|_| AppError::FilesystemRequestFailed)
    }
}

/// 共享 ACP 宿主由 Tauri 作为 sidecar 签名；资源目录只保留原厂程序，避免宿主重复打包。
pub(crate) fn sidecar(name: &str) -> Result<PathBuf, AppError> {
    let executable = std::env::current_exe().map_err(|_| AppError::FilesystemRequestFailed)?;
    let directory = executable
        .parent()
        .ok_or(AppError::FilesystemRequestFailed)?;
    Ok(directory.join(format!("{name}{}", std::env::consts::EXE_SUFFIX)))
}
