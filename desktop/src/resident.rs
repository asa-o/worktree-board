#![windows_subsystem = "windows"]

mod configure;
mod logon;
#[cfg(test)]
mod sandbox;
mod supervisor;
mod update;

use std::{sync::mpsc, thread};
use supervisor::{Action, send, supervise};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, Submenu},
    tray::TrayIconBuilder,
};
use tauri_plugin_autostart::ManagerExt;

fn identifier(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn confirm(question: String) -> bool {
    dialog(question, true)
}

fn dialog(question: String, ask: bool) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_DEFBUTTON2, MB_OK, MB_YESNO};
    let buttons = if ask { MB_YESNO | MB_DEFBUTTON2 } else { MB_OK };
    let message: Vec<u16> = question.encode_utf16().chain([0]).collect();
    let title: Vec<u16> = "Worktree Board\0".encode_utf16().collect();
    // 文字列の末尾に NUL を付け、応答まで保持する。
    unsafe {
        MessageBoxW(std::ptr::null_mut(), message.as_ptr(), title.as_ptr(), buttons) == IDYES
    }
}

fn main() {
    let (tx, rx) = mpsc::channel();
    let second = tx.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_single_instance::init(move |_, argv, _| {
            if argv.len() == 1 {
                send(&second, Action::Open);
            }
        }))
        .plugin(tauri_plugin_autostart::Builder::new()
            .app_name(logon::NAME).arg("--logon").build())
        .setup(move |app| {
            if !configure::prepare() {
                app.handle().exit(0);
                return Ok(());
            }
            let status = MenuItem::new(app, "起動しています", false, None::<&str>)?;
            let open = MenuItem::with_id(app, "open", "ボードを開く", true, None::<&str>)?;
            let retry = MenuItem::with_id(app, "retry", "停止中のボードを再検査", true, None::<&str>)?;
            let setup = std::env::args_os().nth(1).is_some_and(|s| s == "--setup");
            let failed = setup && logon::ask().is_err();
            if setup || std::env::args_os().len() == 1 {
                send(&tx, if setup { Action::Setup } else { Action::Open });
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
            let add = MenuItem::with_id(app, "add", "ブラウザを追加", false, None::<&str>)?;
            let revoke = Submenu::new(app, "ブラウザの許可を取り消す", false)?;
            let menu = Menu::with_items(app, &[&status, &open, &add, &revoke, &retry, &logon, &quit])?;
            if let Some(settings) = configure::menu(app)? {
                menu.insert(&settings, 4)?;
            }
            let approvals = tx.clone();
            let update_check = update::start(app.handle(), tx.clone());
            let connected = update_check.clone();
            if update::enabled() {
                menu.append(&MenuItem::with_id(app, "update", "更新を確認", true, None::<&str>)?)?;
            }
            let icon = app.default_window_icon().ok_or("アイコンがありません")?;
            TrayIconBuilder::new()
                .icon(icon.clone())
                .tooltip("Worktree Board")
                .menu(&menu)
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    id if id.starts_with("integrate-") => configure::show(id),
                    "open" => send(&tx, Action::Open),
                    "add" => send(&tx, Action::Setup),
                    id if id.starts_with("revoke-") && identifier(&id[7..]) => {
                        let id = id[7..].to_owned();
                        let sender = tx.clone();
                        thread::spawn(move || {
                            if confirm(format!("許可 {} の接続をすべて切り、次回から再承認を求めますか？", &id[..8])) {
                                send(&sender, Action::Revoke(id));
                            }
                        });
                    }
                    "update" => { let _ = update_check.try_send(true); }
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
                    if message == "connected" {
                        let _ = connected.try_send(false);
                        return;
                    }
                    let words: Vec<_> = message.split_ascii_whitespace().collect();
                    match words.as_slice() {
                        ["confirm", id, code, mode] if identifier(id) && code.len() == 6 &&
                            code.bytes().all(|b| b.is_ascii_digit()) => {
                            let scope = if *mode == "once" { "今回だけ" } else { "次回以降も" };
                            let question = format!("確認番号　{code}\n\nブラウザに同じ番号が表示されていますか？\n一致した場合のみ、{scope}この PC の操作を許可してください。");
                            let sender = approvals.clone();
                            let id = id.to_string();
                            thread::spawn(move || send(&sender, Action::Respond(id, confirm(question))));
                        }
                        ["permits", port, ids @ ..] if port.parse::<u16>().is_ok() => {
                            let _ = add.set_text(format!("ブラウザを追加（ポート {port}）"));
                            let _ = add.set_enabled(true);
                            while matches!(revoke.remove_at(0), Ok(Some(_))) {}
                            for id in ids.iter().filter(|id| identifier(id)) {
                                if let Ok(item) = MenuItem::with_id(&handle, format!("revoke-{id}"),
                                    format!("許可 {}", &id[..8]), true, None::<&str>) {
                                    let _ = revoke.append(&item);
                                }
                            }
                            let _ = revoke.set_enabled(!ids.is_empty());
                        }
                        _ => {
                            if message == "起動しています" || message.contains("異常終了") {
                                let _ = add.set_enabled(false);
                                let _ = revoke.set_enabled(false);
                            }
                            let _ = status.set_text(message);
                        }
                    }
                });
                handle.exit(0);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("常駐アプリを起動できません。");
}
