pub mod acp_attachments;
pub mod acp_commands;
pub(crate) mod acp_host;
mod acp_input;
mod acp_plan_changes;
mod acp_plan_completion;
mod acp_plan_delivery;

mod acp_plan_executor;
use codexly_service::acp_plan_resources;
#[cfg(test)]
mod acp_plan_resource_transfer_tests;
use codexly_service::acp_plan_scheduler;
use codexly_service::acp_plan_service;
mod acp_prompt_submission;
pub mod acp_task_commands;
mod acp_task_creation;
use codexly_service::acp_task_management;
mod acp_view;
mod app_close;
pub(super) mod app_lifecycle;
mod app_minimize;
pub mod app_storage_commands;
pub(crate) mod app_storage_runtime;
#[cfg(test)]
mod app_storage_runtime_tests;
mod app_update;
pub(crate) mod app_update_runtime;
mod application_generation;
pub mod application_preferences_commands;
pub mod attachment_commands;
pub mod autostart_commands;
pub mod background_commands;
pub mod commands;
pub mod conversation_export_commands;
pub mod desktop_pet_commands;
#[cfg(target_os = "macos")]
mod desktop_pet_panel;
mod desktop_pet_window;
pub mod diagnostic_commands;
pub mod error;
pub mod notification_commands;
pub(crate) mod notification_delivery;
pub mod open_commands;
pub mod pending_resolution;

pub mod pet_commands;
pub(crate) mod product_name;
pub mod project_file_window_commands;
pub mod project_pdf_commands;
pub mod prompt_submission;
mod request_cancellation;
pub mod scheduled_task_commands;
pub mod sidebar_commands;
pub mod sidebar_directory_commands;
pub mod state;
use codexly_service::task_activity;
pub mod task_activity_commands;
#[cfg(test)]
mod task_activity_tests;
pub mod task_board_commands;
mod task_creation;
mod task_workspace;
pub mod temporary_workspace_commands;
pub mod terminal_commands;
pub(crate) mod terminal_lifecycle;
#[cfg(feature = "webview-tests")]
pub mod terminal_probe;
mod terminal_project;
pub mod text_file_commands;
pub mod tray_commands;
#[cfg(test)]
mod tray_commands_tests;
pub(crate) mod tray_visibility_commands;
mod turn_start;
pub mod workspace_commands;
pub mod workspace_discard_commands;
pub mod worktree_task_commands;

pub mod search_commands;

pub mod workspace_file_creation_commands;

pub mod saved_prompts_commands;

pub mod prompt_optimization_commands;

pub mod acp_plan_runtime;

pub mod acp_plan_commands;
