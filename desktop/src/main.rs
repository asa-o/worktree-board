use std::{
    env, io,
    os::windows::process::CommandExt,
    process::{Command, Stdio},
    thread,
};

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = env::current_exe()?.parent().unwrap().to_path_buf();
            let mut child = Command::new(dir.join("node.exe"))
                .current_dir(&dir)
                .args(["--disable-warning=ExperimentalWarning", "board.mjs", "serve"])
                .env_remove("NODE_OPTIONS")
                .env_remove("NODE_PATH")
                .creation_flags(0x08000000) // CREATE_NO_WINDOW
                .stdin(Stdio::piped())
                .spawn()?;
            // 試験親→常駐→子。それぞれの親が消えてもパイプの EOF で終了する。
            let mut pipe = child.stdin.take().unwrap();
            thread::spawn(move || {
                let _ = io::copy(&mut io::stdin(), &mut pipe);
            });
            let handle = app.handle().clone();
            thread::spawn(move || {
                let ok = child.wait().is_ok_and(|status| status.success());
                handle.exit(if ok { 0 } else { 1 });
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("常駐試験を開始できません。");
}
