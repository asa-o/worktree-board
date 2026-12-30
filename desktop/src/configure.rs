use std::{
    io::{self, BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use tauri::{App, Wry, menu::{MenuItem, Submenu}};

static OPEN: AtomicBool = AtomicBool::new(false);

fn directory() -> io::Result<PathBuf> {
    super::update::directory().map_err(|_| io::Error::other("版を確認できません"))
}

pub fn menu(app: &App<Wry>) -> tauri::Result<Option<Submenu<Wry>>> {
    if !directory().is_ok_and(|dir| dir.join("configure.mjs").is_file()) {
        return Ok(None);
    }
    let top = Submenu::new(app, "製品との連携", true)?;
    for (product, label) in [("codex", "Codex"), ("claude", "Claude Code")] {
        for (kind, text) in [("hooks", "フック"), ("mcp", "MCP")] {
            let group = Submenu::new(app, format!("{label} の{text}"), true)?;
            for (mode, verb) in [("add", "追加内容を確認"), ("remove", "解除内容を確認")] {
                let id = format!("integrate-{product}-{kind}-{mode}");
                group.append(&MenuItem::with_id(app, id, verb, true, None::<&str>)?)?;
            }
            top.append(&group)?;
        }
    }
    Ok(Some(top))
}

pub fn prepare() -> bool {
    if !directory().is_ok_and(|dir| dir.join("configure.mjs").is_file()) {
        return true;
    }
    match run(&["location".into()]) {
        Ok(text) if text == "ready" => true,
        other => {
            let notice = other.unwrap_or_else(|_| "保存先を検査できません。".into());
            if !notice.is_empty() { super::dialog(notice, false); }
            false
        }
    }
}

pub struct Reservation;
impl Drop for Reservation {
    fn drop(&mut self) { OPEN.store(false, Ordering::Release); }
}
pub fn reserve() -> Option<Reservation> {
    if OPEN.swap(true, Ordering::AcqRel) { None } else { Some(Reservation) }
}

pub fn show(id: &str) {
    let args: Vec<String> = id.split('-').skip(1).map(str::to_owned).collect();
    if OPEN.swap(true, Ordering::AcqRel) { return; }
    thread::spawn(move || {
        let message = run(&args).unwrap_or_else(|_| "設定を確認できません。ボードと製品の状態を確認してください。".into());
        if !message.is_empty() { super::dialog(message, false); }
        OPEN.store(false, Ordering::Release);
    });
}

fn run(args: &[String]) -> io::Result<String> {
    let dir = directory()?;
    let mut child = Command::new(dir.join("node.exe"))
        .current_dir(&dir)
        .args(["--disable-warning=ExperimentalWarning", "configure.mjs"])
        .args(args)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut result = Err(io::Error::from(io::ErrorKind::InvalidData));
    for round in 0..2 {
        let Some(Ok(line)) = lines.next() else { break };
        if line == "ready ok" && args == ["location"] {
            result = Ok("ready".into());
            break;
        }
        let Some((status, encoded)) = line.split_once(' ') else { break };
        let Ok(bytes) = STANDARD.decode(encoded) else { break };
        let Ok(message) = String::from_utf8(bytes) else { break };
        if status == "notice" {
            result = Ok(message);
            break;
        }
        if round != 0 || status != "confirm" { break; }
        if !super::confirm(message) {
            result = Ok(String::new());
            break;
        }
        if child.stdin.as_mut().unwrap().write_all(b"apply\n").is_err() { break; }
    }
    drop(child.stdin.take());
    child.wait()?;
    result
}
