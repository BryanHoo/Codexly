use std::{
    fs::File,
    io::{self, Read, Seek, Write},
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, ipc::Channel};
use tauri_plugin_updater::Update;
use tokio::sync::Mutex;

use super::{
    app_update::{
        AppUpdate, AppUpdateInstallProgress, CHANGELOG_URL, REPOSITORY_URL, check_for_update,
        download_update, update_info,
    },
    error::AppError,
};
use crate::infrastructure::{app_data, atomic_file, diagnostics};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const STATE_CHANGED: &str = "app-update://changed";
const STARTUP_DELAY: Duration = Duration::from_secs(8);
const CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);
const SETTINGS_FILE: &str = "app-update-settings.json";

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum AutomaticUpdate {
    #[default]
    #[serde(alias = "download")]
    Restart,
    Notify,
    Off,
}

impl AutomaticUpdate {
    fn downloads_automatically(self) -> bool {
        self == Self::Restart
    }
}

#[derive(Default)]
pub(crate) struct AppUpdateRuntime {
    // 检查、下载和安装共用操作锁，确保手动更新可以复用正在下载或已下载的包。
    operation: Arc<Mutex<()>>,
    state: Mutex<UpdateState>,
}

#[derive(Default)]
struct UpdateState {
    mode: AutomaticUpdate,
    checked_at: Option<u64>,
    info: Option<AppUpdate>,
    downloading: bool,
    download_failed: bool,
    staged: Option<(Update, File)>,
    exiting: bool,
    restart: bool,
}

impl UpdateState {
    fn begin_exit(&mut self, code: i32) -> bool {
        self.exiting = true;
        // 只有用户明确请求重启安装时才应用更新，普通退出不安装。
        code == 0 && std::mem::take(&mut self.restart)
    }
}

fn is_release_build() -> bool {
    // 本地也可以用 Release 配置打包，自动更新只依据正式发布时写入的构建标记。
    !cfg!(debug_assertions) && option_env!("CODEXLY_RELEASE_BUILD") == Some("1")
}

fn can_install(app: &AppHandle) -> bool {
    if cfg!(debug_assertions) || !app.config().plugins.0.contains_key("updater") {
        return false;
    }

    // 更新产物开关只控制打包。客户端用已配置的公钥校验下载的发行包。
    #[cfg(target_os = "macos")]
    {
        tauri::utils::platform::current_exe().is_ok_and(|path| is_macos_app(&path))
    }
    #[cfg(target_os = "windows")]
    {
        use tauri::utils::{config::BundleType, platform::bundle_type};
        // 便携 ZIP 没有安装器标记，避免更新时把便携应用换成安装版。
        matches!(bundle_type(), Some(BundleType::Nsis | BundleType::Msi))
    }
    #[cfg(target_os = "linux")]
    {
        // Ubuntu 的 deb 安装由包管理器管理，应用内更新只处理 AppImage。
        app.env().appimage.is_some()
    }
}

#[cfg(target_os = "macos")]
fn is_macos_app(executable: &Path) -> bool {
    // Tauri 替换整个 .app，必须确认程序位于该包的 Contents/MacOS 目录。
    executable
        .parent()
        .filter(|parent| parent.ends_with("Contents/MacOS"))
        .and_then(|parent| parent.ancestors().nth(2))
        .and_then(Path::extension)
        .is_some_and(|extension| extension == "app")
}

async fn read_mode(root: &Path) -> io::Result<AutomaticUpdate> {
    match tokio::fs::read(root.join(SETTINGS_FILE)).await {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(AutomaticUpdate::default()),
        Err(error) => Err(error),
    }
}

async fn write_mode(root: &Path, mode: AutomaticUpdate) -> io::Result<()> {
    atomic_file::write_bytes(&root.join(SETTINGS_FILE), serde_json::to_vec(&mode)?).await
}

pub(crate) fn initialize(app: &AppHandle) -> tauri::Result<()> {
    let root = app_data::directory(app)?;
    let mode = tauri::async_runtime::block_on(read_mode(&root)).unwrap_or_else(|error| {
        diagnostics::record_error("app_update_settings_read_failed", error);
        AutomaticUpdate::Off
    });
    app.manage(AppUpdateRuntime {
        state: Mutex::new(UpdateState {
            mode,
            ..Default::default()
        }),
        ..Default::default()
    });

    if is_release_build() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(STARTUP_DELAY).await;
            loop {
                check(&app, false).await;
                tokio::time::sleep(CHECK_INTERVAL).await;
            }
        });
    }
    Ok(())
}

fn changed(app: &AppHandle) {
    let _ = app.emit_to("main", STATE_CHANGED, ());
}

pub(super) async fn snapshot(app: &AppHandle) -> Value {
    let runtime = app.state::<AppUpdateRuntime>();
    let state = runtime.state.lock().await;
    let local;
    let info = match &state.info {
        Some(info) => info,
        None => {
            local = update_info(VERSION, &Ok(None));
            &local
        }
    };
    let status = if state.downloading {
        "downloading"
    } else if state.staged.is_some() {
        "ready"
    } else if state.download_failed {
        "download-failed"
    } else if state.checked_at.is_none() {
        "unchecked"
    } else {
        info.status
    };
    json!({
        "appVersion": VERSION,
        "automaticUpdate": state.mode,
        "canInstallUpdate": can_install(app),
        "changelogUrl": CHANGELOG_URL,
        "checkedAt": state.checked_at,
        "latestVersion": info.latest_version,
        "releaseNotes": info.release_notes,
        "releaseNotesVersion": info.release_notes_version,
        "repositoryUrl": REPOSITORY_URL,
        "status": status,
        "system": format!("{} ({})", match std::env::consts::OS {
            "macos" => "macOS",
            "windows" => "Windows",
            "linux" => "Linux",
            os => os,
        }, std::env::consts::ARCH),
        "updateAvailable": info.update_available && !state.downloading,
    })
}

pub(super) async fn check(app: &AppHandle, manual: bool) {
    let release_build = is_release_build();
    if !manual && !release_build {
        return;
    }
    let runtime = app.state::<AppUpdateRuntime>();
    let Ok(operation) = runtime.operation.clone().try_lock_owned() else {
        return;
    };
    {
        let state = runtime.state.lock().await;
        if state.exiting || state.restart || (!manual && state.mode == AutomaticUpdate::Off) {
            return;
        }
    }
    let result = check_for_update(app).await;
    let info = update_info(VERSION, &result);
    let update = {
        let mut state = runtime.state.lock().await;
        if state.exiting {
            return;
        }
        state.checked_at = Some(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
        );
        if let Some((staged, _)) = &state.staged {
            // 检查失败时继续保留已经验签的包，新版本出现后才替换准备好的版本。
            if !info.update_available
                || info.latest_version.as_deref() == Some(staged.version.as_str())
            {
                changed(app);
                return;
            }
            state.staged = None;
        }
        // 显式检查也只有在发布版上才可能转入后台下载。
        let download = release_build && state.mode.downloads_automatically() && can_install(app);
        let update = result.ok().flatten().filter(|_| download);
        state.info = Some(info);
        state.download_failed = false;
        state.downloading = update.is_some();
        update
    };
    changed(app);
    if let Some(update) = update {
        // 保留操作锁交给下载任务，检查可返回，另一条更新路径也不会重复下载。
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _operation = operation;
            let version = update.version.clone();
            if let Err(error) = stage(&app, &version, Some(update), None).await {
                diagnostics::record_error("app_update_download_failed", error);
            }
        });
    }
}

async fn stage(
    app: &AppHandle,
    version: &str,
    checked: Option<Update>,
    progress: Option<Channel<AppUpdateInstallProgress>>,
) -> Result<(), AppError> {
    let runtime = app.state::<AppUpdateRuntime>();
    let manual = progress.is_some();
    {
        let mut state = runtime.state.lock().await;
        if state.exiting {
            return Err(AppError::AppUpdateUnavailable);
        }
        if let Some((update, _)) = &state.staged
            && update.version == version
        {
            return Ok(());
        }
        if !manual
            && (!state.mode.downloads_automatically()
                || state
                    .info
                    .as_ref()
                    .and_then(|info| info.latest_version.as_deref())
                    != Some(version))
        {
            state.downloading = false;
            changed(app);
            return Ok(());
        }
        state.downloading = true;
        state.download_failed = false;
    }
    changed(app);
    let result = async {
        // 后台下载复用刚检查的清单。手动安装可能间隔很久，重新确认目标版本仍可用。
        let update = match checked {
            Some(update) => update,
            None => check_for_update(app)
                .await
                .map_err(|_| AppError::AppUpdateCheckFailed)?
                .filter(|update| update.version == version)
                .ok_or(AppError::AppUpdateUnavailable)?,
        };
        let (update, bytes) = download_update(update, progress).await?;
        // 已验签的安装包放入进程专用临时文件，等待退出期间释放大块下载内存。
        tauri::async_runtime::spawn_blocking(move || -> io::Result<_> {
            let mut file = tempfile::tempfile()?;
            file.write_all(&bytes)?;
            file.rewind()?;
            Ok((update, file))
        })
        .await
        .map_err(|_| AppError::AppUpdateInstallFailed)?
        .map_err(|_| AppError::AppUpdateInstallFailed)
    }
    .await;
    let mut state = runtime.state.lock().await;
    state.downloading = false;
    let result = result.map(|package| {
        // 下载结束时重新读取偏好，切换到手动或仅提醒后不接收后台下载结果。
        if !state.exiting && (manual || state.mode.downloads_automatically()) {
            state.staged = Some(package);
        }
    });
    state.download_failed = result.is_err() && !manual && state.mode.downloads_automatically();
    changed(app);
    result
}

pub(super) async fn install(
    app: &AppHandle,
    version: &str,
    progress: Channel<AppUpdateInstallProgress>,
) -> Result<(), AppError> {
    if !can_install(app) {
        return Err(AppError::AppUpdateUnavailable);
    }
    let runtime = app.state::<AppUpdateRuntime>();
    let _operation = runtime.operation.lock().await;
    if runtime.state.lock().await.restart {
        return Err(AppError::AppUpdateUnavailable);
    }
    stage(app, version, None, Some(progress)).await?;
    let mut state = runtime.state.lock().await;
    if state.exiting {
        return Err(AppError::AppUpdateUnavailable);
    }
    state.restart = true;
    drop(state);
    app.exit(0);
    Ok(())
}

pub(super) async fn set_mode(app: &AppHandle, mode: AutomaticUpdate) -> Result<(), AppError> {
    let root = app_data::directory(app).map_err(|_| AppError::FilesystemRequestFailed)?;
    let runtime = app.state::<AppUpdateRuntime>();
    let mut state = runtime.state.lock().await;
    write_mode(&root, mode).await.map_err(|error| {
        diagnostics::record_error("app_update_settings_write_failed", error);
        AppError::FilesystemRequestFailed
    })?;
    state.mode = mode;
    // 关掉后台下载时释放已验签的包，已请求重启安装的除外。
    if !mode.downloads_automatically() && !state.restart {
        state.staged = None;
    }
    state.download_failed = false;
    drop(state);
    changed(app);
    if mode != AutomaticUpdate::Off && is_release_build() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { check(&app, false).await });
    }
    Ok(())
}

pub(super) async fn cancel_restart(app: &AppHandle) {
    app.state::<AppUpdateRuntime>().state.lock().await.restart = false;
}

pub(super) async fn install_on_exit(app: &AppHandle, code: i32) -> bool {
    let runtime = app.state::<AppUpdateRuntime>();
    let mut state = runtime.state.lock().await;
    if !state.begin_exit(code) {
        return false;
    }
    let Some((update, mut file)) = state.staged.take() else {
        return false;
    };
    drop(state);
    // 仅在用户确定安装且本地偏好已保存后通知后台。旧后台不可用时仍允许安装器自行检查占用。
    let daemon = app.state::<super::daemon::Daemon>();
    let prepare = daemon.json::<()>("POST", "/v1/system/prepare-update", ());
    if !matches!(
        tokio::time::timeout(Duration::from_secs(3), prepare).await,
        Ok(Ok(()))
    ) {
        diagnostics::record_error("app_update_prepare_failed", AppError::DaemonUnavailable);
    }
    #[cfg(windows)]
    diagnostics::mark_clean_shutdown(app);
    let result = tauri::async_runtime::spawn_blocking(
        move || -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)?;
            update.restart_after_install(true).install(bytes)?;
            Ok(())
        },
    )
    .await;
    match result {
        Ok(Ok(())) => return true,
        Ok(Err(error)) => diagnostics::record_error("app_update_install_failed", error),
        Err(error) => diagnostics::record_error("app_update_install_failed", error),
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(target_os = "macos")]
    fn app_update_accepts_local_app_bundles_and_excludes_loose_binaries() {
        assert!(is_macos_app(Path::new(
            "/build/bundle/macos/Codexly.app/Contents/MacOS/codexly"
        )));
        assert!(!is_macos_app(Path::new("/build/release/codexly")));
        assert!(!is_macos_app(Path::new("/build/Contents/MacOS/codexly")));
    }

    #[test]
    fn app_update_only_installs_on_explicit_clean_restart() {
        for mode in [
            AutomaticUpdate::Restart,
            AutomaticUpdate::Notify,
            AutomaticUpdate::Off,
        ] {
            let state = |restart| UpdateState {
                mode,
                restart,
                ..Default::default()
            };
            assert!(!state(false).begin_exit(0));
            assert!(!state(true).begin_exit(1));
            assert!(state(true).begin_exit(0));
        }
    }

    #[tokio::test]
    async fn app_update_legacy_download_preference_uses_restart() {
        let root = tempfile::tempdir().unwrap();
        tokio::fs::write(root.path().join(SETTINGS_FILE), br#""download""#)
            .await
            .unwrap();
        let mode = read_mode(root.path()).await.unwrap();
        assert!(mode.downloads_automatically());
        assert_eq!(serde_json::to_value(mode).unwrap(), "restart");
    }

    #[tokio::test]
    async fn app_update_modes_round_trip_and_migrate_missing_settings() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(
            read_mode(root.path()).await.unwrap(),
            AutomaticUpdate::Restart
        );
        for mode in [
            AutomaticUpdate::Notify,
            AutomaticUpdate::Off,
            AutomaticUpdate::Restart,
        ] {
            write_mode(root.path(), mode).await.unwrap();
            assert_eq!(read_mode(root.path()).await.unwrap(), mode);
        }
    }
}
