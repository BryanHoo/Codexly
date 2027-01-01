mod application;
pub mod domain;
use codexly_service::encoding;
mod infrastructure;

// 原生出站 HTTP 与 Web 服务端保持相同的产品标识。
pub(crate) const HTTP_USER_AGENT: &str = "Codexly";

use tauri::Manager;

use application::{
    app_lifecycle::{MainWindowLifecycle, handle_run_event, handle_window_event},
    app_storage_commands::{
        initialize_app_storage, list_custom_backgrounds, read_custom_background,
        update_app_preferences, update_custom_backgrounds,
    },
    app_storage_runtime::AppStorageRuntime,
    autostart_commands::enable_autostart,
    background_commands::download_workbench_background,
    commands::{get_app_info, install_app_update, set_automatic_app_update},
    conversation_export_commands::save_conversation_export,
    daemon_transport::{
        acknowledge_runtime_events, cancel_native_request, daemon_request, daemon_send,
        daemon_subscribe,
    },
    desktop_pet_commands::{
        DesktopPetRuntime, configure_desktop_pet, get_desktop_pet_drag_strategy,
        get_desktop_pet_position, get_desktop_pet_state, layout_desktop_pet, move_desktop_pet,
        open_desktop_pet_task, set_desktop_pet_drag_position, show_desktop_pet,
        start_desktop_pet_native_drag,
    },
    diagnostic_commands::{export_diagnostics, record_frontend_diagnostic},
    notification_commands::NotificationRuntime,
    open_commands::open_external_url,
    project_file_window_commands::open_project_file_window,
    state::AppState,
    temporary_workspace_commands::{
        choose_temporary_workspace_root, get_temporary_workspace_settings,
    },
    tray_commands::setup_tray,
    tray_visibility_commands::{get_tray_icon_visible, set_tray_icon_visible},
};
use infrastructure::diagnostics;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    if diagnostics::observer_entry() {
        return;
    }
    diagnostics::install_panic_hook();
    let context = tauri::generate_context!();
    #[cfg(windows)]
    diagnostics::bootstrap_windows(&context.config().identifier);
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());
    // 测试驱动只由显式 feature 注入，使 release 性能构建与正式 release 完全隔离。
    #[cfg(feature = "webview-tests")]
    let builder = builder
        .plugin(tauri_plugin_wdio::init())
        .plugin(tauri_plugin_wdio_webdriver::init());
    // WDIO 已注册全局 logger；测试构建不能再次安装正式诊断 logger。
    #[cfg(not(feature = "webview-tests"))]
    let builder = builder.plugin(diagnostics::plugin());
    let mut updater_headers = tauri::http::HeaderMap::new();
    updater_headers.insert(
        tauri::http::header::USER_AGENT,
        tauri::http::HeaderValue::from_static(HTTP_USER_AGENT),
    );
    let result = builder
        // 仅注册系统登录启动能力，由设置开关显式启用；LaunchAgent 兼容旧版 macOS。
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_updater::Builder::new()
                .headers(updater_headers)
                .build(),
        )
        .manage(AppState::default())
        .manage(AppStorageRuntime::default())
        .manage(application::product_name::ProductName::default())
        .manage(DesktopPetRuntime::default())
        .manage(NotificationRuntime::default())
        .manage(MainWindowLifecycle::default())
        .manage(application::terminal_lifecycle::TerminalLifecycle::default())
        .setup(|app| {
            diagnostics::initialize(app.handle())?;
            if let Err(error) =
                tauri::async_runtime::block_on(application::daemon::connect(app.handle()))
            {
                application::app_lifecycle::report_startup_failure(app.handle(), error);
                return Ok(());
            }
            application::notification_delivery::initialize(app.handle());
            setup_tray(app.handle())?;
            application::app_update_runtime::initialize(app.handle())?;
            if let Some(window) = app.get_webview_window("main") {
                application::terminal_lifecycle::bind_window(app.handle(), &window);
            }
            application::daemon::observe(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(windows)]
            if matches!(event, tauri::WindowEvent::Destroyed) {
                windows_process_platform::diagnostics::forget_webview(window.label());
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<AppState>().requests.revoke(window.label());
            }
            handle_window_event(window, event);
        })
        .on_page_load(|webview, payload| {
            #[cfg(windows)]
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                diagnostics::observe_webview(webview);
            }
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                webview.state::<AppState>().requests.revoke(webview.label());
            }
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                let manager = webview.state::<AppState>().terminals.clone();
                let generation = manager.generation();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(error) = manager.close_generation(&generation) {
                        diagnostics::record_error("terminal_reload_cleanup_failed", error);
                    }
                });
            }
        })
        .register_asynchronous_uri_scheme_protocol(
            "task-attachment",
            |context, request, responder| {
                let app = context.app_handle().clone();
                let label = context.webview_label().to_owned();
                tauri::async_runtime::spawn(async move {
                    responder.respond(
                        application::daemon_transport::respond(&app, &label, request).await,
                    );
                });
            },
        )
        .invoke_handler(tauri::generate_handler![
            daemon_request,
            daemon_subscribe,
            daemon_send,
            application::notification_commands::dismiss_task_notifications,
            enable_autostart,
            get_tray_icon_visible,
            set_tray_icon_visible,
            #[cfg(feature = "webview-tests")]
            application::terminal_probe::probe_terminal_protocol,
            #[cfg(feature = "webview-tests")]
            application::terminal_probe::inspect_project_terminal_test,
            application::terminal_commands::connect_project_terminals,
            application::terminal_commands::create_project_terminal,
            application::terminal_commands::write_project_terminal,
            application::terminal_commands::resize_project_terminal,
            application::terminal_commands::ack_project_terminal,
            application::terminal_commands::close_project_terminal,
            application::terminal_commands::remove_project_terminal,
            initialize_app_storage,
            update_app_preferences,
            list_custom_backgrounds,
            read_custom_background,
            update_custom_backgrounds,
            acknowledge_runtime_events,
            cancel_native_request,
            get_app_info,
            install_app_update,
            set_automatic_app_update,
            record_frontend_diagnostic,
            export_diagnostics,
            save_conversation_export,
            get_temporary_workspace_settings,
            choose_temporary_workspace_root,
            configure_desktop_pet,
            get_desktop_pet_state,
            get_desktop_pet_drag_strategy,
            get_desktop_pet_position,
            show_desktop_pet,
            set_desktop_pet_drag_position,
            start_desktop_pet_native_drag,
            move_desktop_pet,
            layout_desktop_pet,
            open_desktop_pet_task,
            download_workbench_background,
            open_project_file_window,
            open_external_url,
        ])
        .build(context);

    let app = match result {
        Ok(app) => app,
        Err(error) => {
            eprintln!("failed to build Codexly: {error}");
            return;
        }
    };
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            application::notification_delivery::clear(app, None);
            diagnostics::mark_clean_shutdown(app);
        }
        handle_run_event(app, event);
    });
}
