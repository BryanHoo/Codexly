use std::sync::RwLock;

use tauri::{AppHandle, Manager};

pub(super) const KEY: &str = "codeagent:product-name:v1";
const DEFAULT_NAME: &str = "Codexly";

#[derive(Default)]
pub(crate) struct ProductName {
    value: RwLock<Option<String>>,
    pub(super) update: tokio::sync::Mutex<()>,
}

impl ProductName {
    fn set(&self, value: Option<&str>, initialize: bool) -> bool {
        let value = value
            .unwrap_or_default()
            .replace(['\0', '\r', '\n'], "")
            .trim()
            .to_owned();
        let value = if value.is_empty() {
            DEFAULT_NAME.to_owned()
        } else {
            value
        };
        let mut current = self
            .value
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *current == Some(value.clone()) || (initialize && current.is_some()) {
            return false;
        }
        *current = Some(value);
        true
    }
}

pub(super) fn current(app: &AppHandle) -> String {
    app.state::<ProductName>()
        .value
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone()
        .unwrap_or_else(|| DEFAULT_NAME.to_owned())
}

pub(super) async fn apply(app: &AppHandle, value: Option<&str>, initialize: bool) {
    if !app.state::<ProductName>().set(value, initialize) {
        return;
    }
    let app = app.clone();
    let activities = app
        .state::<super::state::AppState>()
        .task_activity_snapshot()
        .await;
    // 窗口和菜单共用原生主线程，后续任务投影仍从同一份名称读取。
    if let Err(error) = app.clone().run_on_main_thread(move || {
        let name = current(&app);
        if let Some(window) = app.get_webview_window("main")
            && let Err(error) = window.set_title(&name)
        {
            crate::infrastructure::diagnostics::record_error("product_name_window_failed", error);
        }
        #[cfg(target_os = "macos")]
        if let Err(error) = super::app_lifecycle::update_macos_app_menu(&app, &name) {
            crate::infrastructure::diagnostics::record_error("product_name_menu_failed", error);
        }
        if let Err(error) = super::tray_commands::render_tray_task_activities(&app, &activities) {
            crate::infrastructure::diagnostics::record_error("product_name_tray_failed", error);
        }
    }) {
        crate::infrastructure::diagnostics::record_error("product_name_dispatch_failed", error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_window_initialization_keeps_the_saved_name() {
        let name = ProductName::default();
        assert!(name.set(Some(" CodeAgent "), true));
        assert!(name.set(Some("Studio & Lab"), false));
        assert!(!name.set(Some("CodeAgent"), true));
        assert_eq!(name.value.read().unwrap().as_deref(), Some("Studio & Lab"));
        assert!(name.set(None, false));
        assert_eq!(name.value.read().unwrap().as_deref(), Some(DEFAULT_NAME));
    }
}
