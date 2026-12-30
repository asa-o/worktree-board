#![windows_subsystem = "windows"]

use std::{
    env, fs, io,
    os::windows::process::CommandExt,
    process::{Command, ExitCode},
};

fn version(value: &str) -> bool {
    let mut parts = value.split('.');
    (0..3).all(|_| {
        parts.next().is_some_and(|p| {
            p.parse::<u16>().is_ok_and(|n| n.to_string() == p)
        })
    }) && parts.next().is_none()
}

fn launch() -> io::Result<ExitCode> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() != 2 || !(args[0] == "codex" || args[0] == "claude")
        || !(args[1] == "hook" || args[1] == "mcp")
    {
        return Ok(ExitCode::from(2));
    }
    let exe = env::current_exe()?;
    let root = exe.parent().unwrap();
    let marker = root.join("active-version.txt");
    if fs::symlink_metadata(&marker)?.len() > 17 {
        return Ok(ExitCode::FAILURE);
    }
    let active = fs::read_to_string(marker)?;
    if !version(&active) {
        return Ok(ExitCode::FAILURE);
    }
    // 起動時に一度だけ選択。親も子も終了するまで実行ファイルを使用中に保つ。
    let dir = root.join("versions").join(active);
    let code = Command::new(dir.join("node.exe"))
        .current_dir(&dir)
        .args(["--disable-warning=ExperimentalWarning", "bridge.mjs"])
        .args(args)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .creation_flags(0x08000000)
        .status()?;
    Ok(if code.success() { ExitCode::SUCCESS } else { ExitCode::FAILURE })
}

fn main() -> ExitCode {
    launch().unwrap_or(ExitCode::FAILURE)
}

#[test]
fn only_one_numeric_version() {
    assert!(version("0.0.1"));
    assert!(version("65535.3.0"));
    for bad in ["", "../1.2.3", "01.2.3", "0.2", "1.2.3\n", "1.2.3.4", "+1.2.3", "1.2.65536"] {
        assert!(!version(bad));
    }
}
