use crate::supervisor::Monitor;
use serde_json::Value;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use tauri::{AppHandle, Manager, State, Url, WebviewWindow};
use windows::{
    core::{w, HSTRING},
    Win32::{
        Foundation::HWND,
        UI::{
            Shell::ShellExecuteW,
            WindowsAndMessaging::{
                MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_YESNO, SW_SHOWNORMAL,
            },
        },
    },
};

const CHANGED: &str = "確認内容が変わりました。削除する対象を選び直してください。";

#[derive(Default)]
pub struct Review {
    pending: Mutex<Option<(Value, Value)>>,
    dirty: AtomicBool,
}

impl Review {
    pub fn unsaved(&self) -> bool {
        self.dirty.load(Ordering::Acquire)
    }
}

#[tauri::command]
pub fn set_unsaved(review: State<'_, Review>, dirty: bool) {
    review.dirty.store(dirty, Ordering::Release);
}

fn confirm(owner: isize, text: &str) -> bool {
    unsafe {
        MessageBoxW(
            Some(HWND(owner as _)),
            &HSTRING::from(text),
            w!("Worktree Board の確認"),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING,
        ) == IDYES
    }
}

pub fn discard(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|window| window.hwnd().ok())
        .is_some_and(|owner| confirm(owner.0 as isize, "未保存の入力を破棄して終了しますか？"))
}

fn link(href: &str) -> Option<Url> {
    if href.len() > 8192 || href.chars().any(char::is_control) {
        return None;
    }
    let url = Url::parse(href).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

#[tauri::command]
pub fn open_memo_link(href: String) -> Result<(), &'static str> {
    let url = link(&href).ok_or("このリンクは開けません。")?;
    open_url(url.as_str(), "既定のブラウザを起動できません。")
}

// 起動先は常駐側で照合した UUID からのみ組み立てる。URL と実 ID は画面へ返さない。
fn chat_url(data: &Value) -> Option<String> {
    let id = data["id"].as_str()?;
    if id.len() != 36
        || !id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
    {
        return None;
    }
    match data["source"].as_str()? {
        "codex" => Some(format!("codex://threads/{id}")),
        "claude" => Some(format!("claude://code/continue?session=local_{id}")),
        _ => None,
    }
}

#[tauri::command]
pub async fn open_chat(monitor: State<'_, Monitor>, input: Value) -> Result<Value, &'static str> {
    let selecting = input.get("choice").is_some();
    let data = monitor.call("open_chat", input).await?;
    if !selecting && data["choices"].is_array() {
        return Ok(data);
    }
    let url = chat_url(&data).ok_or(if selecting {
        "選んだチャットを再確認できません。候補を開き直してください。"
    } else {
        "この PC に一致するチャットが見つかりません。作業の更新や履歴の有無を確認してください。"
    })?;
    open_url(
        &url,
        "デスクトップアプリを起動できません。インストールとリンクの関連付けを確認してください。",
    )?;
    Ok(Value::Null)
}

// 画面からパスや実行コマンドを受け取らず、設定本文も画面に渡さない。
fn editor_command(file: &str) -> Option<std::process::Command> {
    let path = std::path::Path::new(file);
    if !path.is_absolute()
        || !matches!(
            path.file_name()?.to_str()?,
            "hooks.json"
                | "config.toml"
                | "settings.json"
                | ".claude.json"
                | "worktree-board-mcp.json"
        )
    {
        return None;
    }
    let system = std::path::PathBuf::from(std::env::var_os("SystemRoot")?).join("System32");
    let mut editor = std::process::Command::new(system.join("notepad.exe"));
    editor.arg(path);
    Some(editor)
}

#[tauri::command]
pub async fn open_integration(
    monitor: State<'_, Monitor>,
    input: Value,
) -> Result<(), &'static str> {
    let file = monitor.call("open_integration", input).await?;
    let mut editor = file
        .as_str()
        .and_then(editor_command)
        .ok_or("設定ファイルを確認できません。")?;
    editor
        .spawn()
        .map_err(|_| "メモ帳を起動できません。設定ファイルを直接開いてください。")?;
    Ok(())
}

fn open_url(url: &str, error: &'static str) -> Result<(), &'static str> {
    let result = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(url),
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    if result.0 as isize <= 32 {
        return Err(error);
    }
    Ok(())
}

#[tauri::command]
pub async fn preview_cleanup(
    monitor: State<'_, Monitor>,
    review: State<'_, Review>,
    input: Value,
) -> Result<Value, &'static str> {
    review.pending.lock().map_err(|_| CHANGED)?.take();
    let generation = input["generation"].clone();
    let data = monitor.call("preview_cleanup", input).await?;
    if data["confirmation"].is_string() {
        review
            .pending
            .lock()
            .map_err(|_| CHANGED)?
            .replace((generation, data.clone()));
    }
    Ok(data)
}

// 表示するパス・件数と許可項目は、常駐側が再検査した直近の結果から求める。
fn prompt(plan: &Value, approval: &Value) -> Option<String> {
    if plan["confirmation"].as_str()? != approval["confirmation"].as_str()? {
        return None;
    }
    let targets: Vec<_> = plan["items"]
        .as_array()?
        .iter()
        .filter(|item| item["blocked"].is_null())
        .collect();
    let branches = approval["branches"].as_array()?;
    if !(1..=100).contains(&targets.len())
        || branches.len() > targets.len()
        || branches.iter().any(|id| {
            !targets
                .iter()
                .any(|item| &item["id"] == id && item["canDeleteBranch"] == true)
        })
    {
        return None;
    }
    let residual = targets.iter().any(|item| item["residual"] == true);
    if residual != (approval["residual"] == true)
        || (residual && (targets.len() != 1 || !branches.is_empty()))
    {
        return None;
    }
    let mut ignored = 0;
    let mut warned = 0;
    let mut paths = String::new();
    for (index, item) in targets.iter().enumerate() {
        ignored += item["ignored"].as_u64()?;
        warned += usize::from(!item["warnings"].as_array()?.is_empty());
        if index < 4 {
            let path = item["path"].as_str()?;
            if path.chars().any(char::is_control) {
                return None;
            }
            paths.push_str(path);
            paths.push('\n');
        }
    }
    if (ignored > 0 && approval["includeIgnored"] != true)
        || (warned > 0 && approval["allowWarnings"] != true)
    {
        return None;
    }
    if residual {
        return Some(format!(
            "Git 登録が終了した場所の残ったフォルダを削除しますか？\n\n{paths}\n残存ファイル {} 件（無視ファイル {ignored} 件を含む）\nブランチと作業履歴は残ります。ごみ箱には入りません。",
            targets[0]["files"].as_u64()?
        ));
    }
    if targets.len() > 4 {
        paths.push_str(&format!("ほか {} 件\n", targets.len() - 4));
    }
    Some(format!(
        "作業フォルダ {} 件を削除しますか？\n\n{paths}\n注意事項あり {warned} 件、無視ファイル {ignored} 件を含みます。\n同時に削除するローカルブランチ {} 件\nごみ箱には入りません。元に戻せません。",
        targets.len(), branches.len()
    ))
}

#[tauri::command]
pub async fn confirm_cleanup(
    window: WebviewWindow,
    monitor: State<'_, Monitor>,
    review: State<'_, Review>,
    input: Value,
) -> Result<Value, &'static str> {
    // キャンセル・同時押下でも同じ確認を二度使わせない。
    let (generation, plan) = review
        .pending
        .lock()
        .map_err(|_| CHANGED)?
        .take()
        .ok_or(CHANGED)?;
    if generation != input["generation"] {
        return Err(CHANGED);
    }
    let text = prompt(&plan, &input["approval"]).ok_or(CHANGED)?;
    let owner = window.hwnd().map_err(|_| CHANGED)?.0 as isize;
    let yes = tauri::async_runtime::spawn_blocking(move || confirm(owner, &text))
        .await
        .map_err(|_| CHANGED)?;
    if !yes {
        return Ok(Value::Null);
    }
    monitor.call("confirm_cleanup", input).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn settings_editor() {
        let file = r"D:\架空の設定 & 連携\config.toml";
        let editor = editor_command(file).unwrap();
        assert!(std::path::Path::new(editor.get_program()).ends_with("System32/notepad.exe"));
        assert_eq!(editor.get_args().collect::<Vec<_>>(), vec![file]);
        assert!(editor_command("settings.json").is_none());
        assert!(editor_command(r"D:\架空\other.json").is_none());
    }

    #[test]
    fn desktop_chats() {
        let id = "10000000-0000-4000-8000-000000000001";
        let url = |source: &str, id: &str| chat_url(&json!({"source":source,"id":id}));
        assert_eq!(url("codex", id), Some(format!("codex://threads/{id}")));
        assert_eq!(
            url("claude", id),
            Some(format!("claude://code/continue?session=local_{id}"))
        );
        assert!(url("other", id).is_none());
        assert!(url("claude", "last").is_none());
        assert!(url("codex", &format!("{id}?prompt=x")).is_none());
        assert!(url("codex", &id.replace('-', "/")).is_none());
        assert!(chat_url(&Value::Null).is_none());
    }

    #[test]
    fn links() {
        assert!(link("https://example.invalid/メモ").is_some());
        for invalid in [
            "file:///example",
            "javascript:alert(1)",
            "https://u:p@example.invalid",
            "http://x\n",
        ] {
            assert!(link(invalid).is_none());
        }
    }

    #[test]
    fn residual_needs_separate_confirmation() {
        let plan = json!({"confirmation":"b","items":[
            {"id":"1","path":"sample","files":2,"ignored":1,"warnings":["登録終了"],"residual":true,"blocked":null}
        ]});
        let mut approval = json!({"confirmation":"b","branches":[],"includeIgnored":true,"allowWarnings":true});
        assert!(prompt(&plan, &approval).is_none());
        approval["residual"] = json!(true);
        let message = prompt(&plan, &approval).unwrap();
        assert!(message.contains("残存ファイル 2 件") && message.contains("ブランチと作業履歴は残ります"));
        approval["branches"] = json!(["1"]);
        assert!(prompt(&plan, &approval).is_none());
    }

    #[test]
    fn approved_targets_only() {
        let plan = json!({"confirmation":"a","items":[
            {"id":"1","path":"sample","ignored":1,"warnings":["処理中"],"canDeleteBranch":false,"blocked":null},
            {"id":"2","path":"locked","blocked":"ロック中"}
        ]});
        let mut approval = json!({"confirmation":"a","branches":[],"includeIgnored":true,"allowWarnings":true});
        let message = prompt(&plan, &approval).unwrap();
        assert!(
            message.contains("sample")
                && !message.contains("locked")
                && message.contains("1 件を削除")
        );
        for (key, value) in [
            ("confirmation", json!("b")),
            ("branches", json!(["1"])),
            ("branches", json!(["2"])),
            ("includeIgnored", json!(false)),
            ("allowWarnings", json!(false)),
        ] {
            let old = approval[key].take();
            approval[key] = value;
            assert!(prompt(&plan, &approval).is_none());
            approval[key] = old;
        }
    }
}
