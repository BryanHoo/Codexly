mod file_creation;
pub use file_creation::create_project_file;
mod attachment_range;
pub use attachment_range::{AttachmentRange, attachment_range};
mod attachments;
mod file_search;
mod file_search_index;
mod files;
mod git_capture;
mod git_commit_context;
mod git_diff;
mod git_discard;
mod git_history;
mod git_index_selection;
mod git_models;
mod git_patch;
mod git_process;
mod git_protocol;
mod git_read;
mod git_remote;
mod git_repository;
mod git_snapshot;
mod git_stats;
mod git_status_page;
mod git_status_parse;
mod git_stream;
mod git_untracked;
mod git_worktree;
mod git_write;
mod open;
mod path_guard;
mod prompt;
pub use prompt::{provider_input, valid_prompt};
#[cfg(test)]
mod performance_baseline_tests;
mod text_files;
mod user_file;
pub use user_file::{UserFile, check_user_target, resolve_user_path, user_path};

#[cfg(test)]
mod git_boundary_tests;
#[cfg(test)]
mod git_diff_tests;
#[cfg(test)]
mod git_integrity_tests;
#[cfg(test)]
mod git_output_tests;
#[cfg(test)]
mod git_read_regression_tests;
#[cfg(test)]
mod git_scale_tests;
#[cfg(test)]
mod git_stats_tests;
#[cfg(test)]
mod git_tests;
#[cfg(test)]
mod git_workflow_tests;

pub(crate) use attachments::attachment_directory;
pub use attachments::{
    AttachmentBudget, AttachmentResponse, InlineTextBudget, MAX_ATTACHMENT_REFS,
    MAX_FILE_TOTAL_BYTES, MAX_IMAGE_TOTAL_BYTES, MAX_IMAGES, import_attachment, max_content_bytes,
    media_type, store_attachment, store_upload, validate_attachment,
};
pub use file_search::{ProjectFileSearch, search_session};
pub use files::{
    byte_range, delete_project_file, list_project_files, read_source_file, read_source_target,
    rename_project_file,
};
pub use git_commit_context::prepare_commit_message;
pub use git_discard::discard_changes;
pub use git_history::get_commit_diff_page;
pub use git_read::{
    get_commit_diff, get_commit_files, get_git_file_page, get_git_file_status, get_git_history,
};
pub use git_remote::{PushMutationInput, RemoteAction, operate_project_remote};
pub use git_status_page::get_git_status_page;
pub use git_worktree::{create_worktree, list_worktrees, switch_worktree};
pub use git_write::{commit_changes, create_branch, git_lock, push_commits, switch_branch};
pub use open::{open_path, platform_apps};
pub use path_guard::{WorkspaceError, allowed_in, canonical_root, resolve_existing};
pub use text_files::{
    MAX_TEXT_BYTES, SaveTextInput, read_text_file, read_text_file_revision, revision_of,
    save_text_file,
};

pub use git_read::get_git_status;
