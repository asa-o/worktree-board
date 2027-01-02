use crate::job;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};
use tauri::{AppHandle, Emitter, Manager};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout, Command},
    sync::{mpsc, oneshot, watch},
    time::{sleep, timeout, Instant},
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

const VERSION: u64 = 19;

// 最大100か所を一つずつ再検査する間は通常の読み取りの制限時間で子を終了しない。
fn limit(op: &str) -> Duration {
    Duration::from_secs(match op {
        "preview_cleanup" => 900,
        "create_backup" | "restore_backup" => 300,
        _ => 35,
    })
}
const LIMIT: usize = 4 * 1024 * 1024;
const STOPPED: &str =
    "監視停止中です。保存先の使用状況と同梱ファイルを確認して再試行してください。";
type Reply = Result<Value, &'static str>;

struct Call {
    op: &'static str,
    args: Value,
    answer: oneshot::Sender<Reply>,
}

pub struct Monitor {
    requests: mpsc::Sender<Call>,
    retry: mpsc::Sender<()>,
    stop: watch::Sender<bool>,
    ready: watch::Receiver<Option<bool>>,
}

impl Monitor {
    pub fn start(app: AppHandle) -> Self {
        let (requests, mut queue) = mpsc::channel::<Call>(16);
        let (retry, mut manual) = mpsc::channel(1);
        let (stop, mut stopping) = watch::channel(false);
        let (state, ready) = watch::channel(None);
        tauri::async_runtime::spawn(async move {
            let mut failures = 0;
            while !*stopping.borrow() {
                let start = Instant::now();
                let _ = serve(&app, &mut queue, &mut stopping, &state).await;
                state.send_replace(Some(false));
                // 応答を失った登録を次の世代へ渡さない。
                while let Ok(call) = queue.try_recv() {
                    let _ = call.answer.send(Err(STOPPED));
                }
                if *stopping.borrow() {
                    break;
                }
                if start.elapsed() > Duration::from_secs(60) {
                    failures = 0;
                }
                failures += 1;
                let _ = app.emit_to(
                    "main",
                    "monitor",
                    if failures <= 3 {
                        "restarting"
                    } else {
                        "stopped"
                    },
                );
                tokio::select! {
                    _ = stopping.changed() => break,
                    _ = manual.recv() => failures = 0,
                    _ = sleep(Duration::from_secs(1 << failures.min(3))), if failures <= 3 => (),
                }
            }
            app.exit(0);
        });
        Self {
            requests,
            retry,
            stop,
            ready,
        }
    }

    pub async fn call(&self, op: &'static str, args: Value) -> Reply {
        // 初回の版照合が終わるまで「監視停止」を表示しない。
        if op == "list_places" && self.ready.borrow().is_none() {
            let mut startup = self.ready.clone();
            timeout(Duration::from_secs(16), startup.wait_for(Option::is_some))
                .await
                .map_err(|_| STOPPED)?
                .map_err(|_| STOPPED)?;
        }
        let (answer, reply) = oneshot::channel();
        {
            let ready = self.ready.borrow();
            if *ready != Some(true) || *self.stop.borrow() {
                return Err(STOPPED);
            }
            self.requests
                .try_send(Call { op, args, answer })
                .map_err(|_| "処理中です。しばらくお待ちください。")?;
        }
        // キュー待ちは実行時間に含めない。先行する一括確認中に一覧取得だけが
        // 時間切れになると、確認中の画面や実行結果を失う。各処理の上限は serve で管理。
        reply.await.map_err(|_| STOPPED)?
    }

    pub fn retry(&self) {
        if *self.ready.borrow() == Some(false) {
            let _ = self.retry.try_send(());
        }
    }
    pub fn shutdown(&self) {
        self.stop.send_replace(true);
    }
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
struct Change {
    generation: String,
    sequence: u64,
    ids: Vec<String>,
}

struct Pipe {
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    buffer: Vec<u8>,
    id: u64,
    generation: String,
}

impl Pipe {
    async fn read(&mut self, app: &AppHandle) -> Result<Option<Value>, ()> {
        // select! で中断されても行の途中から再開できるようにする。
        let mut bounded = (&mut self.output).take((LIMIT + 1 - self.buffer.len()) as u64);
        let count = bounded
            .read_until(b'\n', &mut self.buffer)
            .await
            .map_err(|_| ())?;
        if count == 0 || self.buffer.last() != Some(&b'\n') {
            return Err(());
        }
        let frame: Value = serde_json::from_slice(&self.buffer).map_err(|_| ())?;
        self.buffer.clear();
        if frame["version"] != VERSION {
            return Err(());
        }
        if let Some(data) = frame.get("change") {
            let change: Change = serde_json::from_value(data.clone()).map_err(|_| ())?;
            if self.generation.is_empty() || change.generation != self.generation {
                return Err(());
            }
            let _ = app.emit_to("main", "places-changed", change);
            Ok(None)
        } else {
            Ok(Some(frame))
        }
    }

    async fn exchange(&mut self, app: &AppHandle, op: &str, args: Value) -> Result<Reply, ()> {
        self.id += 1;
        let mut frame = serde_json::to_vec(&json!({
            "version": VERSION, "id": self.id, "op": op, "args": args,
        }))
        .map_err(|_| ())?;
        if frame.len() > 32768 {
            return Ok(Err("入力が長すぎます。"));
        }
        frame.push(b'\n');
        self.input.write_all(&frame).await.map_err(|_| ())?;
        self.input.flush().await.map_err(|_| ())?;
        loop {
            if let Some(mut reply) = self.read(app).await? {
                if reply["id"] != self.id {
                    return Err(());
                }
                if let Some(result) = reply.get_mut("result") {
                    return Ok(Ok(result.take()));
                }
                return Ok(Err(match reply["error"].as_str().ok_or(())? {
                    "chat" => "この PC のチャット履歴を確認できません。しばらくしてから再試行してください。",
                    "backup" => "控え、整合性、保存先の空き容量と権限を確認してください。",
                    "conflict" if op == "change_memo" => "メモが変更または移動されました。入力を控えてから開き直してください。",
                    "invalid" if op == "change_memo" => "空白、4,000文字を超える入力、認証情報の形式は保存できません。",
                    "conflict" if op == "erase_records" => "削除する記録が変わりました。件数を確認し直してください。",
                    "conflict" if op == "confirm_cleanup" => "確認が無効になりました。削除内容を確認し直してください。",
                    "editor" => "設定ファイルを開けません。ファイルの有無とアクセス権を確認し、再確認してください。",
                    "integration" => "連携設定を確認できません。設定先、控え、変更の有無を確認し、差分を再取得してください。",
                    "conflict" if matches!(op, "correct_report" | "change_link" | "change_question") => {
                        "報告の版、作業先端または依頼の状態が変わりました。詳細と判断待ちを確認してください。"
                    }
                    "invalid" if op == "correct_report" => "段階、保留理由、入力の長さと内容を確認してください。",
                    "different_repository" => "移動前と同じリポジトリか確認できません。移動先のフォルダと Git 履歴を確認してください。",
                    "conflict" => "登録済み、更新中、または設定や先端が変わりました。一覧を確認してください。",
                    "missing" => "対象が見つかりません。一覧を再取得してください。",
                    "history_changed" => "Git の履歴や先端が変わりました。一覧と履歴を再取得してください。",
                    "invalid" => "入力が正しくありません。ローカルの絶対パス、表示名、比較先を確認してください。",
                    "too_large" => "取得結果のサイズが上限を超えました。",
                    _ => "処理できません。Git とリポジトリの場所を確認してください。",
                }));
            }
        }
    }
}

async fn serve(
    app: &AppHandle,
    queue: &mut mpsc::Receiver<Call>,
    stop: &mut watch::Receiver<bool>,
    ready: &watch::Sender<Option<bool>>,
) -> Result<(), ()> {
    // Tauri が返す拡張形式のパスは Node の ESM 読み込みに渡さない。
    let resource = app.path().resource_dir().map_err(|_| ())?;
    let dir = dunce::simplified(&resource).join("runtime");
    let mut child = Command::new(dir.join("board-node.exe"))
        .arg("--disable-warning=ExperimentalWarning")
        .arg(dir.join("core.mjs"))
        .current_dir(&dir)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .creation_flags(CREATE_NO_WINDOW)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| ())?;
    let _job = job::bind(&child)?;
    let mut pipe = Pipe {
        input: child.stdin.take().ok_or(())?,
        output: BufReader::new(child.stdout.take().ok_or(())?),
        buffer: vec![],
        id: 0,
        generation: String::new(),
    };
    let hello = timeout(
        Duration::from_secs(15),
        pipe.exchange(app, "hello", json!({})),
    )
    .await
    .map_err(|_| ())??
    .map_err(|_| ())?;
    pipe.generation = hello["generation"].as_str().ok_or(())?.to_owned();
    ready.send_replace(Some(true));
    let _ = app.emit_to("main", "monitor", "ready");
    while !*stop.borrow() {
        tokio::select! {
            _ = stop.changed() => break,
            event = pipe.read(app) => if event?.is_some() { return Err(()); },
            call = queue.recv() => {
                let Some(call) = call else { break };
                if call.answer.is_closed() { continue; }
                let reply = timeout(limit(call.op), pipe.exchange(app, call.op, call.args)).await.map_err(|_| ())??;
                let _ = call.answer.send(reply);
            }
        }
    }
    let _ = timeout(Duration::from_secs(5), async {
        let _ = pipe.exchange(app, "shutdown", json!({})).await;
        drop(pipe);
        let _ = child.wait().await;
    })
    .await;
    Ok(())
}
