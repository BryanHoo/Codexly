fn main() {
    let windows_target = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows");
    if windows_target {
        // Keep every final Rust target on the same Common Controls activation context.
        let manifest_path = std::path::PathBuf::from(
            std::env::var_os("OUT_DIR").expect("Cargo should provide OUT_DIR"),
        )
        .join("common-controls-v6.manifest");
        std::fs::write(
            &manifest_path,
            include_bytes!("windows-common-controls-v6.manifest"),
        )
        .expect("failed to write Windows application manifest");
        println!("cargo::rustc-link-arg=/MANIFEST:EMBED");
        println!(
            "cargo::rustc-link-arg=/MANIFESTINPUT:{}",
            manifest_path.display()
        );
    }

    // 所有应用命令先进入 ACL 清单；窗口仍需在 capability 中显式授权。
    let app_manifest = tauri_build::AppManifest::new().commands(&[
        "daemon_request",
        "daemon_subscribe",
        "daemon_send",
        "dismiss_task_notifications",
        "enable_autostart",
        "get_tray_icon_visible",
        "set_tray_icon_visible",
        "probe_terminal_protocol",
        "inspect_project_terminal_test",
        "connect_project_terminals",
        "create_project_terminal",
        "write_project_terminal",
        "resize_project_terminal",
        "ack_project_terminal",
        "close_project_terminal",
        "remove_project_terminal",
        "initialize_app_storage",
        "update_app_preferences",
        "list_custom_backgrounds",
        "read_custom_background",
        "update_custom_backgrounds",
        "acknowledge_runtime_events",
        "cancel_native_request",
        "get_app_info",
        "install_app_update",
        "set_automatic_app_update",
        "record_frontend_diagnostic",
        "export_diagnostics",
        "save_conversation_export",
        "get_temporary_workspace_settings",
        "choose_temporary_workspace_root",
        "configure_desktop_pet",
        "get_desktop_pet_state",
        "get_desktop_pet_drag_strategy",
        "get_desktop_pet_position",
        "show_desktop_pet",
        "set_desktop_pet_drag_position",
        "start_desktop_pet_native_drag",
        "move_desktop_pet",
        "layout_desktop_pet",
        "open_desktop_pet_task",
        "download_workbench_background",
        "open_project_file_window",
        "open_external_url",
    ]);

    let mut attributes = tauri_build::Attributes::new().app_manifest(app_manifest);
    if windows_target {
        attributes = attributes
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    }
    tauri_build::try_build(attributes).expect("failed to build Tauri application");
}
