use super::{configure, update};
use std::{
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
    Install(std::sync::Arc<update::Package>, Sender<bool>),
    Unavailable,
    Retry,
    Quit,
}

enum Outcome {
    Quit,
    Blocked,
    Crashed,
    Restart,
}

fn spawn(dir: std::path::PathBuf, trial: &Option<update::Journal>) -> io::Result<(Child, Receiver<String>)> {
    let args = trial.as_ref().map(|j| ["--trial", &j.check]).into_iter().flatten();
    let mut child = Command::new(dir.join("node.exe"))
        .current_dir(&dir)
        .args(["--disable-warning=ExperimentalWarning", "resident.mjs"])
        .args(args)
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
    let Ok((dir, mut trial)) = update::launch() else {
        notify("版と更新記録が一致しません。修復が必要です");
        return Outcome::Blocked;
    };
    let Ok((mut child, signals)) = spawn(dir, &trial) else {
        if update::returning(&trial) { return Outcome::Restart; }
        notify("実行ファイルを確認してください");
        return Outcome::Blocked;
    };
    let mut installing = None;
    let mut ready = false;
    let started = Instant::now();
    let mut blocked = false;
    loop {
        if trial.is_some() && started.elapsed() > Duration::from_secs(45) {
            drop(child.stdin.take());
            let _ = child.wait();
            if update::returning(&trial) { return Outcome::Restart; }
            notify("更新後の照合を完了できません。修復が必要です");
            return Outcome::Blocked;
        }
        match actions.recv_timeout(Duration::from_millis(100)) {
            Ok(Action::Install(package, reply)) if ready && installing.is_none() => {
                if let Some(lock) = configure::reserve() {
                    notify("更新前に編集中の画面と送信を確認しています");
                    if child.stdin.as_mut().unwrap().write_all(b"prepare\n").is_ok() {
                        installing = Some((package, reply, lock));
                    }
                }
            }
            Ok(Action::Unavailable) if ready => notify("更新を確認できません。現在の版で続けます"),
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
        let stopped = pending.iter().any(|line| line == "stopped");
        for signal in pending {
            let text = match signal.as_str() {
                "connected" => { notify("connected"); continue; }
                "deferred" => {
                    installing = None;
                    notify("更新を保留しました。編集・送信・空き容量を確認してください");
                    continue;
                }
                "healthy" if trial.is_some() => {
                    let mut check = trial.take().unwrap();
                    if update::root().and_then(|root| check.confirm(&root)).is_err() ||
                        child.stdin.as_mut().unwrap().write_all(b"activate\n").is_err() {
                        drop(child.stdin.take());
                        let _ = child.wait();
                        notify("更新の確定に失敗しました。再検査してください");
                        return Outcome::Blocked;
                    }
                    continue;
                }
                s if s.starts_with("checkpoint ") && installing.is_some() => {
                    let (package, reply, _lock) = installing.take().unwrap();
                    let check = &s[11..];
                    drop(child.stdin.take());
                    let closed = child.wait().is_ok_and(|code| code.success()) &&
                        (stopped || signals.iter().any(|line| line == "stopped"));
                    if closed {
                        notify("Windows 版を更新しています");
                        let _ = reply.send(package.install(check.to_owned()).is_ok());
                    }
                    return Outcome::Restart;
                }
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
            if update::returning(&trial) { return Outcome::Restart; }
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
            Outcome::Restart => continue,
            Outcome::Crashed => {
                if let Some(wait) = backoff(failures) {
                    failures += 1;
                    notify("異常終了したため再起動を待っています");
                    let deadline = Instant::now() + wait;
                    loop {
                        match actions.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                            Ok(action @ (Action::Open | Action::Setup)) => open = Some(action),
                            Ok(Action::Respond(..) | Action::Revoke(_) | Action::Install(..) | Action::Unavailable) => continue,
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
                Ok(Action::Open | Action::Setup | Action::Respond(..) | Action::Revoke(_) | Action::Install(..) | Action::Unavailable) => continue,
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
