use std::{
    env,
    io::{self, BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, RecvTimeoutError, Sender},
    thread,
    time::{Duration, Instant},
};

pub enum Action {
    Open,
    Setup,
    Respond(String, bool),
    Revoke(String),
    Retry,
    Quit,
}

enum Outcome {
    Quit,
    Blocked,
    Crashed,
}

fn spawn() -> io::Result<(Child, Receiver<String>)> {
    let exe = env::current_exe()?;
    let dir = exe.parent().unwrap().join("versions").join(option_env!("WTB_RELEASE_VERSION").unwrap_or(env!("CARGO_PKG_VERSION")));
    let mut child = Command::new(dir.join("node.exe"))
        .current_dir(&dir)
        .args(["--disable-warning=ExperimentalWarning", "resident.mjs"])
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = child.stdout.take().unwrap();
    let (send, receive) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                break;
            }
        }
    });
    Ok((child, receive))
}

fn run_once(actions: &Receiver<Action>, notify: &impl Fn(&str), open: &mut Option<Action>) -> Outcome {
    let Ok((mut child, signals)) = spawn() else {
        notify("実行ファイルを確認してください");
        return Outcome::Blocked;
    };
    let mut ready = false;
    let mut blocked = false;
    loop {
        match actions.recv_timeout(Duration::from_millis(100)) {
            Ok(Action::Quit) | Err(RecvTimeoutError::Disconnected) => {
                notify("終了しています");
                drop(child.stdin.take());
                let _ = child.wait();
                return Outcome::Quit;
            }
            Ok(action @ (Action::Open | Action::Setup)) => *open = Some(action),
            Ok(Action::Respond(id, allow)) if ready => {
                if let Some(pipe) = child.stdin.as_mut() {
                    let _ = writeln!(pipe, "{} {id}", if allow { "allow" } else { "deny" });
                }
            }
            Ok(Action::Revoke(id)) if ready => {
                if let Some(pipe) = child.stdin.as_mut() {
                    let _ = writeln!(pipe, "revoke {id}");
                }
            }
            _ => {}
        }
        // 終了直前に届いた診断も読み切る。先に終了コードだけで異常終了と判定しない。
        let exited = matches!(child.try_wait(), Ok(Some(_)));
        let pending: Vec<_> = if exited {
            signals.iter().collect()
        } else {
            signals.try_iter().collect()
        };
        for signal in pending {
            let text = match signal.as_str() {
                "ready" | "local" => {
                    ready = true;
                    if signal == "ready" { "起動済み" } else { "起動済み（この PC のみ）" }
                }
                "permission-error" => "許可の取消を保存できません。再度取り消してください",
                _ if signal.starts_with("confirm ") || signal.starts_with("permits ") => {
                    notify(&signal);
                    continue;
                }
                "scan-failed" => "走査に失敗しました。画面から再取得してください",
                "git-missing" => "Git が見つかりません",
                "git-unsupported" => "Git の版とアクセス権を確認してください",
                "port-busy" => "ポートが使用中です",
                "db-busy" => "同じ保存先が使用中です",
                "target-conflict" => "接続先の一致と設定の保存先を確認してください",
                "startup-failed" => "設定、保存先と配布物を確認してください",
                _ => continue,
            };
            blocked = !ready;
            notify(text);
        }
        if blocked {
            drop(child.stdin.take());
            let _ = child.wait();
            return Outcome::Blocked;
        }
        if ready && let Some(action) = open.take() && let Some(pipe) = child.stdin.as_mut() {
            let _ = pipe.write_all(if matches!(action, Action::Setup) { b"setup\n" } else { b"open\n" });
        }
        if exited {
            return Outcome::Crashed;
        }
    }
}

fn backoff(failures: usize) -> Option<Duration> {
    [1, 2, 4].get(failures).map(|&s| Duration::from_secs(s))
}

pub fn supervise(actions: Receiver<Action>, notify: impl Fn(&str)) {
    let mut open = None;
    let mut failures = 0;
    loop {
        let started = Instant::now();
        notify("起動しています");
        let outcome = run_once(&actions, &notify, &mut open);
        if started.elapsed() >= Duration::from_secs(60) {
            failures = 0;
        }
        match outcome {
            Outcome::Quit => return,
            Outcome::Crashed => {
                if let Some(wait) = backoff(failures) {
                    failures += 1;
                    notify("異常終了したため再起動を待っています");
                    let deadline = Instant::now() + wait;
                    loop {
                        match actions.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                            Ok(action @ (Action::Open | Action::Setup)) => open = Some(action),
                            Ok(Action::Respond(..) | Action::Revoke(_)) => continue,
                            Ok(Action::Retry) | Err(RecvTimeoutError::Timeout) => break,
                            _ => return,
                        }
                    }
                    continue;
                }
                notify("異常終了が続いたため停止しました");
            }
            Outcome::Blocked => {}
        }
        open = None;
        loop {
            match actions.recv() {
                Ok(Action::Retry) => break,
                Ok(Action::Open | Action::Setup | Action::Respond(..) | Action::Revoke(_)) => continue,
                _ => return,
            }
        }
        failures = 0;
    }
}

pub fn send(sender: &Sender<Action>, action: Action) {
    let _ = sender.send(action);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_retries() {
        assert_eq!(backoff(0), Some(Duration::from_secs(1)));
        assert_eq!(backoff(1), Some(Duration::from_secs(2)));
        assert_eq!(backoff(2), Some(Duration::from_secs(4)));
        assert_eq!(backoff(3), None);
    }
}
