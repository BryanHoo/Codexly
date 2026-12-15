use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, ipc::Channel};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};

use super::error::AppError;

pub(super) const CHANGELOG_URL: &str = "https://github.com/BryanHoo/Codexly/blob/main/CHANGELOG.md";
pub(super) const REPOSITORY_URL: &str = "https://github.com/BryanHoo/Codexly";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_RELEASE_NOTES_BYTES: usize = 32 * 1024;
// 从仓库根目录内置联合版本日志，保持在线入口与离线展示内容一致。
const CHANGELOG: &str = include_str!("../../../../CHANGELOG.md");

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppUpdateInstallProgress {
    downloaded_bytes: u64,
    sequence: u64,
    total_bytes: Option<u64>,
}

#[derive(Debug, PartialEq)]
pub(super) struct AppUpdate {
    pub(super) latest_version: Option<String>,
    pub(super) release_notes: String,
    pub(super) release_notes_version: String,
    pub(super) status: &'static str,
    pub(super) update_available: bool,
}

pub(super) async fn check_for_update(
    app: &AppHandle<impl tauri::Runtime>,
) -> tauri_plugin_updater::Result<Option<Update>> {
    // 清单同时提供版本、平台产物和可选日志，由 updater 统一选包并比较版本。
    app.updater_builder()
        .timeout(REQUEST_TIMEOUT)
        .configure_client(|client| client.connect_timeout(CONNECT_TIMEOUT))
        .build()?
        .check()
        .await
}

pub(super) fn update_info(
    current_version: &str,
    result: &tauri_plugin_updater::Result<Option<Update>>,
) -> AppUpdate {
    let status = match result {
        Ok(Some(update)) => {
            let version = &update.version;
            let notes = update.body.as_deref().unwrap_or_default().trim();
            // 旧版清单的 notes 可能为空，不能因此阻断更新或把本地日志标为新版本。
            let release_notes = if notes.is_empty() {
                format!("[CHANGELOG.md]({REPOSITORY_URL}/blob/v{version}/CHANGELOG.md)")
            } else {
                truncate_notes(notes)
            };
            return AppUpdate {
                latest_version: Some(version.clone()),
                release_notes,
                release_notes_version: version.clone(),
                status: "available",
                update_available: true,
            };
        }
        Ok(None) => "current",
        Err(UpdaterError::Reqwest(error)) if error.is_timeout() || error.is_connect() => {
            "connection-failed"
        }
        Err(_) => "check-failed",
    };
    AppUpdate {
        latest_version: None,
        release_notes: local_release_notes(current_version),
        release_notes_version: current_version.to_owned(),
        status,
        update_available: false,
    }
}

pub(super) async fn download_update(
    mut update: Update,
    on_progress: Option<Channel<AppUpdateInstallProgress>>,
) -> Result<(Update, Vec<u8>), AppError> {
    let mut downloaded_bytes = 0_u64;
    let mut sequence = 0_u64;
    // 清单与大安装包使用不同的超时，避免慢速下载反过来拖住版本检查。
    update.timeout = Some(Duration::from_secs(15 * 60));
    let bytes = update
        .download(
            move |chunk_bytes, total_bytes| {
                if let Some(channel) = &on_progress {
                    downloaded_bytes = downloaded_bytes.saturating_add(chunk_bytes as u64);
                    sequence = sequence.saturating_add(1);
                    // 关闭设置页后仍可完成下载，失效的进度订阅无需中断更新。
                    let _ = channel.send(AppUpdateInstallProgress {
                        downloaded_bytes,
                        sequence,
                        total_bytes,
                    });
                }
            },
            || {},
        )
        .await
        .map_err(|_| AppError::AppUpdateInstallFailed)?;
    Ok((update, bytes))
}

fn local_release_notes(version: &str) -> String {
    // 内置当前版本日志，离线或 GitHub 不可用时仍可随时查看。
    let heading = format!("## [{version}] - ");
    let Some(start) = CHANGELOG.find(&heading) else {
        return format!("## [{version}]");
    };
    let section = &CHANGELOG[start..];
    let end = section.find("\n## [").unwrap_or(section.len());
    truncate_notes(section[..end].trim())
}

fn truncate_notes(notes: &str) -> String {
    if notes.len() <= MAX_RELEASE_NOTES_BYTES {
        return notes.trim().to_owned();
    }
    let mut end = MAX_RELEASE_NOTES_BYTES;
    while !notes.is_char_boundary(end) {
        end -= 1;
    }
    notes[..end].trim().to_owned()
}

#[cfg(test)]
mod tests;
