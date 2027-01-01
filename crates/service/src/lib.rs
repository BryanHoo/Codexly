//! Web 与桌面共用的本地业务和存储层，禁止依赖传输协议与 Tauri 运行时。
pub mod acp_process;
pub mod acp_records;
pub mod acp_task_creation;
pub mod acp_task_management;
pub mod acp_transport;
pub mod acp_workspace;
pub mod app_data_migration;
pub mod app_storage;
#[cfg(test)]
mod app_storage_tests;
pub mod browser;
pub mod catalog_search;
pub mod conversation;
pub mod conversation_export;
pub use codexly_shared::{atomic_file, encoding};
pub mod events;
pub mod file_change;
mod file_patch;
pub mod generation;
pub mod local_catalog;
pub mod npm_registry;
pub mod project_root;
pub mod runtime;
pub mod search;
pub mod sidebar;
pub mod sqlite_journal;
mod sqlite_migrations;
pub mod task_activity;
mod task_notification;
pub mod workspace;

/// 与共享 AgentEngineSchema 保持一致；不允许路径片段、Unicode 混淆或空自定义标识。
pub fn valid_agent_engine(value: &str) -> bool {
    value == "codex"
        || value.strip_prefix("acp-").is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 96
                && id.as_bytes()[0].is_ascii_alphanumeric()
                && id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

mod acp_plan_discovery;
pub mod acp_plan_resources;
pub mod acp_plan_scheduler;
pub mod acp_plan_service;
mod asset_cache;
pub mod bing_wallpaper;
pub mod filesystem;
mod pet_assets;
pub mod pets;
pub mod project_directory_create;
pub mod queued_media;
pub mod scheduled_task;
pub mod scheduled_tasks;
#[cfg(test)]
mod scheduled_tasks_tests;
pub mod temporary_workspace;
pub mod temporary_workspace_settings;
