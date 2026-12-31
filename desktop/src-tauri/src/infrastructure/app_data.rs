use std::{io, path::PathBuf};
use tauri::{AppHandle, Manager, Runtime};

/// 所有持久业务数据共用用户主目录；不随 Codex 配置、安装位置或当前工作目录变化。
pub fn directory<R: Runtime>(app: &AppHandle<R>) -> io::Result<PathBuf> {
    #[cfg(any(debug_assertions, feature = "webview-tests"))]
    if let Some(path) = replay_directory()? {
        return Ok(path);
    }
    app.path()
        .home_dir()
        .map(|home| home.join(".codexly"))
        .map_err(io::Error::other)
}

pub fn legacy_directories<R: Runtime>(app: &AppHandle<R>) -> io::Result<Vec<PathBuf>> {
    #[cfg(any(debug_assertions, feature = "webview-tests"))]
    if replay_directory()?.is_some() {
        // 回放工作区从空目录开始，不能导入当前账号的旧任务或助手配置。
        return Ok(vec![]);
    }
    let home = app.path().home_dir().map_err(io::Error::other)?;
    let codex_home = std::env::var_os("CODEX_HOME")
        .filter(|value| !value.is_empty())
        .map_or_else(|| home.join(".codex"), PathBuf::from);
    let sources = vec![
        codex_home.join("codexly"),
        home.join(".codex/codexly"),
        app.path().app_data_dir().map_err(io::Error::other)?,
    ];
    Ok(sources)
}

#[cfg(any(debug_assertions, feature = "webview-tests"))]
fn replay_directory() -> io::Result<Option<PathBuf>> {
    let Some(value) = std::env::var_os("CODEXLY_DEV_REPLAY_DATA") else {
        return Ok(None);
    };
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Replay 数据目录必须使用绝对路径",
        ));
    }
    Ok(Some(path))
}
