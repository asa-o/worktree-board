#![windows_subsystem = "windows"]

mod job;
mod supervisor;

use serde_json::{json, Value};
use supervisor::Monitor;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;

#[tauri::command]
async fn list_places(monitor: State<'_, Monitor>) -> Result<Value, &'static str> {
    monitor.call("list_places", json!({})).await
}

#[tauri::command]
async fn add_project(monitor: State<'_, Monitor>, path: String) -> Result<Value, &'static str> {
    if path.is_empty() || path.len() > 16384 || path.contains('\0') {
        return Err("パスを確認してください。");
    }
    monitor.call("add_project", json!({ "path": path })).await
}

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
            add_project,
            rescan,
            retry_monitor,
            startup_status,
            change_startup
        ])
        .setup(|app| {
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
                    "quit" => app.state::<Monitor>().shutdown(),
                    _ => (),
                })
                .build(app)?;
            if std::env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new("--tray")) {
                show_board(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("Windows 版を起動できません。WebView2 とインストール先を確認してください。");
}
