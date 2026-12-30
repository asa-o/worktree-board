#![windows_subsystem = "windows"]

mod logon;
#[cfg(test)]
mod sandbox;
mod supervisor;

use std::{sync::mpsc, thread};
use supervisor::{Action, send, supervise};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::TrayIconBuilder,
};
use tauri_plugin_autostart::ManagerExt;

fn main() {
    let (tx, rx) = mpsc::channel();
    let second = tx.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(move |_, argv, _| {
            if argv.len() == 1 {
                send(&second, Action::Open);
            }
        }))
        .plugin(tauri_plugin_autostart::Builder::new()
            .app_name(logon::NAME).arg("--logon").build())
        .setup(move |app| {
            let status = MenuItem::new(app, "起動しています", false, None::<&str>)?;
            let open = MenuItem::with_id(app, "open", "ボードを開く", true, None::<&str>)?;
            let retry = MenuItem::with_id(app, "retry", "停止中のボードを再検査", true, None::<&str>)?;
            let setup = std::env::args_os().nth(1).is_some_and(|s| s == "--setup");
            let failed = setup && logon::ask().is_err();
            if setup || std::env::args_os().len() == 1 {
                send(&tx, Action::Open);
            }
            let registered = logon::registered();
            let label = match registered {
                Err(_) => "ログオン設定を確認できません",
                _ if failed => "ログオン設定を変更できません",
                Ok(true) if !app.autolaunch().is_enabled().unwrap_or(false) =>
                    "ログオン時に起動（Windows 側で無効）",
                _ => "ログオン時に起動",
            };
            let logon = CheckMenuItem::with_id(app, "logon", label, registered.is_ok(),
                registered.unwrap_or(false), None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&status, &open, &retry, &logon, &quit])?;
            let icon = app.default_window_icon().ok_or("アイコンがありません")?;
            TrayIconBuilder::new()
                .icon(icon.clone())
                .tooltip("Worktree Board")
                .menu(&menu)
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "open" => send(&tx, Action::Open),
                    "retry" => send(&tx, Action::Retry),
                    "quit" => send(&tx, Action::Quit),
                    "logon" => {
                        let ok = logon.is_checked().map_err(|_| ()).and_then(logon::set);
                        let _ = logon.set_checked(logon::registered().unwrap_or(false));
                        let label = if ok.is_err() {
                            "ログオン設定を変更できません"
                        } else if logon::registered() == Ok(true) && !app.autolaunch().is_enabled().unwrap_or(false) {
                            "ログオン時に起動（Windows 側で無効）"
                        } else {
                            "ログオン時に起動"
                        };
                        let _ = logon.set_text(label);
                    }
                    _ => {}
                })
                .build(app)?;
            let handle = app.handle().clone();
            thread::spawn(move || {
                supervise(rx, |message| {
                    let _ = status.set_text(message);
                });
                handle.exit(0);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("常駐アプリを起動できません。");
}
