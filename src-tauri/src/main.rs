#![windows_subsystem = "windows"]

mod confirmation;
mod folder;
mod job;
mod placement;
mod supervisor;

use serde_json::{json, Value};
use supervisor::Monitor;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;

// WebView からは列挙した用途だけを受け付ける。引数の構造は常駐側の共通スキーマで検査する。
macro_rules! board_command {
    ($op:ident) => {
        #[tauri::command]
        async fn $op(monitor: State<'_, Monitor>, input: Value) -> Result<Value, &'static str> {
            monitor.call(stringify!($op), input).await
        }
    };
}
board_command!(list_places);
board_command!(change_reader);
board_command!(manage_sharing);
board_command!(read_shared);
board_command!(read_shared_detail);
board_command!(read_timeline);
board_command!(read_notices);
board_command!(read_graph);
board_command!(add_project);
board_command!(edit_project);
board_command!(read_place);
board_command!(list_commits);
board_command!(preview_integration);
board_command!(apply_integration);
board_command!(auto_relocate);
board_command!(correct_report);
board_command!(change_link);
board_command!(change_question);
board_command!(recheck_place);
board_command!(list_memos);
board_command!(change_memo);
board_command!(archive_task);
board_command!(archive_place);
board_command!(set_inactivity);
board_command!(set_retention);
board_command!(preview_erasure);
board_command!(erase_records);
board_command!(list_backups);
board_command!(create_backup);
board_command!(restore_backup);
board_command!(cleanup_status);

#[tauri::command]
async fn rescan(monitor: State<'_, Monitor>) -> Result<Value, &'static str> {
    monitor.call("rescan", json!({})).await
}

#[tauri::command]
fn retry_monitor(monitor: State<'_, Monitor>) {
    monitor.retry();
}

#[tauri::command]
fn startup_status(app: AppHandle) -> Result<bool, &'static str> {
    app.autolaunch()
        .is_enabled()
        .map_err(|_| "ログオン時の設定を確認できません。")
}

#[tauri::command]
fn change_startup(app: AppHandle, enabled: bool) -> Result<bool, &'static str> {
    let manager = app.autolaunch();
    if enabled {
        manager.enable()
    } else {
        manager.disable()
    }
    .map_err(|_| "ログオン時の設定を変更できません。")?;
    startup_status(app)
}

fn show_board(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if let Ok(hwnd) = window.hwnd() {
            placement::restore(windows::Win32::Foundation::HWND(hwnd.0));
        }
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_board(app)
        }))
        .plugin(tauri_plugin_autostart::Builder::new().arg("--tray").build())
        .invoke_handler(tauri::generate_handler![
            list_places,
            change_reader,
            manage_sharing,
            read_shared,
            read_shared_detail,
            read_timeline,
            read_notices,
            read_graph,
            add_project,
            edit_project,
            read_place,
            confirmation::open_chat,
            list_commits,
            preview_integration,
            apply_integration,
            auto_relocate,
            confirmation::open_integration,
            correct_report,
            change_link,
            change_question,
            recheck_place,
            list_memos,
            change_memo,
            archive_task,
            archive_place,
            set_inactivity,
            set_retention,
            preview_erasure,
            erase_records,
            list_backups,
            create_backup,
            restore_backup,
            confirmation::preview_cleanup,
            confirmation::confirm_cleanup,
            cleanup_status,
            confirmation::open_memo_link,
            confirmation::set_unsaved,
            folder::pick_folder,
            rescan,
            retry_monitor,
            startup_status,
            change_startup
        ])
        .setup(|app| {
            app.manage(placement::WindowState::default());
            app.manage(confirmation::Review::default());
            app.manage(Monitor::start(app.handle().clone()));
            tauri::WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                .on_navigation(|url| {
                    url.origin().ascii_serialization() == "https://tauri.localhost"
                })
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            let open = MenuItem::with_id(app, "open", "ボードを開く", true, None::<&str>)?;
            let scan = MenuItem::with_id(app, "rescan", "この PC を再取得", true, None::<&str>)?;
            let settings = MenuItem::with_id(app, "settings", "設定", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &scan, &settings, &quit])?;
            TrayIconBuilder::new()
                .tooltip("Worktree Board")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::DoubleClick { .. } = event {
                        show_board(tray.app_handle());
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_board(app),
                    "rescan" => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if handle
                                .state::<Monitor>()
                                .call("rescan", json!({}))
                                .await
                                .is_err()
                            {
                                show_board(&handle);
                            }
                        });
                    }
                    "settings" => {
                        show_board(app);
                        let _ = app.emit_to("main", "settings", ());
                    }
                    "quit" => {
                        if app.state::<confirmation::Review>().unsaved() {
                            show_board(app);
                            if !confirmation::discard(app) {
                                return;
                            }
                        }
                        if let Some(hwnd) =
                            app.get_webview_window("main").and_then(|w| w.hwnd().ok())
                        {
                            app.state::<placement::WindowState>()
                                .record(windows::Win32::Foundation::HWND(hwnd.0), true);
                        }
                        app.state::<Monitor>().shutdown();
                    }
                    _ => (),
                })
                .build(app)?;
            if std::env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new("--tray")) {
                show_board(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            let close = matches!(event, WindowEvent::CloseRequested { .. });
            if close || matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_)) {
                if let Ok(hwnd) = window.hwnd() {
                    window
                        .state::<placement::WindowState>()
                        .record(windows::Win32::Foundation::HWND(hwnd.0), close);
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("Windows 版を起動できません。WebView2 とインストール先を確認してください。");
}
