use codexly_shared::task_activity;
mod app_close;
pub(crate) mod app_lifecycle;
mod app_minimize;
pub(crate) mod app_storage_commands;
pub(crate) mod app_storage_runtime;
#[cfg(test)]
mod app_storage_runtime_tests;
mod app_update;
pub(crate) mod app_update_runtime;
pub(crate) mod autostart_commands;
pub(crate) mod background_commands;
pub(crate) mod commands;
pub(crate) mod conversation_export_commands;
pub(crate) mod daemon;
pub(crate) mod daemon_transport;
pub(crate) mod desktop_pet_commands;
#[cfg(target_os = "macos")]
mod desktop_pet_panel;
mod desktop_pet_window;
pub(crate) mod diagnostic_commands;
pub(crate) mod error;
pub(crate) mod notification_commands;
pub(crate) mod notification_delivery;
pub(crate) mod open_commands;
pub(crate) mod product_name;
pub(crate) mod project_file_window_commands;
mod request_cancellation;
pub(crate) mod state;
pub(crate) mod temporary_workspace_commands;
pub(crate) mod terminal_commands;
pub(crate) mod terminal_lifecycle;
#[cfg(feature = "webview-tests")]
pub(crate) mod terminal_probe;
mod terminal_project;
pub(crate) mod tray_commands;
#[cfg(test)]
mod tray_commands_tests;
pub(crate) mod tray_visibility_commands;
pub(crate) mod web_access;
