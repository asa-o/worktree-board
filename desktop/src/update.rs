use crate::supervisor::Action;
use reqwest::{Client, redirect::Policy};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{
    env, fs::{self, File, OpenOptions}, io::Write,
    os::windows::{fs::OpenOptionsExt, process::CommandExt}, path::{Path, PathBuf},
    process::Command, sync::mpsc::{self, Sender, SyncSender}, thread, time::Duration,
};
use tauri_plugin_updater::{Updater, UpdaterExt};

type Result<T> = std::result::Result<T, ()>;
const PERSONAL: bool = option_env!("WTB_RELEASE_PERSONAL").is_some();
const ORIGIN: Option<&str> = option_env!("WTB_RELEASE_ORIGIN");
const KEY: Option<&str> = option_env!("W0_PUBLIC_KEY");
const BINDING: Option<&str> = option_env!("WTB_RELEASE_BINDING");
const LATEST: &str = "/updates/stable/latest.json";
const PERIOD: u64 = 6 * 60 * 60;
const LIMIT: usize = 128 * 1024 * 1024;
const MARKER: &str = "active-version.txt";
const RECORD: &str = "update.json";

pub fn enabled() -> bool {
    cfg!(all(windows, target_arch = "x86_64")) && ORIGIN.is_some_and(|url|
        if PERSONAL { url.starts_with("https://") && url != "https://board.example.com" }
        else { url == "https://board.example.com" })
        && KEY.is_some() && BINDING.is_some()
}
fn version(tag: &str) -> Result<Version> {
    let v = Version::parse(tag).map_err(|_| ())?;
    if v.pre.is_empty() && v.build.is_empty() && v.major.max(v.minor).max(v.patch) <= 65535 && v.to_string() == tag {
        Ok(v)
    } else { Err(()) }
}
pub fn root() -> Result<PathBuf> {
    Ok(env::current_exe().map_err(|_| ())?.parent().ok_or(())?.to_owned())
}
fn read(root: &Path, name: &str) -> Result<String> {
    let path = root.join(name);
    let info = fs::symlink_metadata(&path).map_err(|_| ())?;
    if !info.is_file() || info.len() > 1024 { return Err(()); }
    fs::read_to_string(path).map_err(|_| ())
}
fn atomic(root: &Path, name: &str, text: &str) -> Result<()> {
    let mut out = tempfile::NamedTempFile::new_in(root).map_err(|_| ())?;
    out.write_all(text.as_bytes()).map_err(|_| ())?;
    out.as_file().sync_all().map_err(|_| ())?;
    out.persist(root.join(name)).map_err(|_| ())?;
    Ok(())
}
fn current(root: &Path) -> Result<String> {
    let tag = read(root, MARKER)?;
    if version(&tag)? < version(option_env!("WTB_RELEASE_VERSION").unwrap_or("0.0.1"))? { return Err(()); }
    Ok(tag)
}
pub fn directory() -> Result<PathBuf> {
    let root = root()?;
    let tag = if enabled() { current(&root)? } else { env!("CARGO_PKG_VERSION").into() };
    Ok(root.join("versions").join(tag))
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
enum Phase { Installing, Prepared, Testing, Returning, Failed, Confirmed }
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Journal {
    phase: Phase,
    old: String,
    new: String,
    pub check: String,
}
impl Journal {
    fn load(root: &Path) -> Result<Option<Self>> {
        if !root.join(RECORD).try_exists().map_err(|_| ())? { return Ok(None); }
        let entry: Self = serde_json::from_str(&read(root, RECORD)?).map_err(|_| ())?;
        if version(&entry.new)? <= version(&entry.old)? || entry.check.len() != 36
            || !entry.check.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') { return Err(()); }
        Ok(Some(entry))
    }
    fn mark(&mut self, root: &Path, phase: Phase) -> Result<()> {
        self.phase = phase;
        atomic(root, RECORD, &serde_json::to_string(self).map_err(|_| ())?)
    }
    pub fn confirm(&mut self, root: &Path) -> Result<()> {
        if current(root)? != self.old { return Err(()); }
        if self.phase == Phase::Testing {
            atomic(root, MARKER, &self.new)?;
            self.mark(root, Phase::Confirmed)
        } else if self.phase == Phase::Returning {
            self.mark(root, Phase::Failed)
        } else { Err(()) }
    }
}

// 起動検査は一度だけ。中断した検査を繰り返さず、旧版も同じ控えと DB の照合を要求する。
fn recover(root: &Path, active: &str) -> Result<Option<Journal>> {
    let Some(mut journal) = Journal::load(root)? else { return Ok(None) };
    match journal.phase {
        Phase::Confirmed if active == journal.new => Ok(None),
        Phase::Testing if active == journal.new => { journal.mark(root, Phase::Confirmed)?; Ok(None) }
        Phase::Failed if active == journal.old => Ok(None),
        Phase::Prepared if active == journal.old => {
            journal.mark(root, Phase::Testing)?;
            Ok(Some(journal))
        }
        Phase::Installing | Phase::Testing | Phase::Returning if active == journal.old => {
            journal.mark(root, Phase::Returning)?;
            Ok(Some(journal))
        }
        _ => Err(()),
    }
}
pub fn launch() -> Result<(PathBuf, Option<Journal>)> {
    if !enabled() { return Ok((directory()?, None)); }
    let root = root()?;
    let active = current(&root)?;
    let trial = recover(&root, &active)?;
    let tag = trial.as_ref().filter(|j| j.phase == Phase::Testing).map_or(&active, |j| &j.new);
    Ok((root.join("versions").join(tag), trial))
}
pub fn returning(trial: &Option<Journal>) -> bool {
    trial.as_ref().is_some_and(|j| j.phase == Phase::Testing)
}

#[derive(Deserialize, Serialize, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
struct Manifest { version: String, platforms: Platforms }
#[derive(Deserialize, Serialize, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
struct Platforms { #[serde(rename = "windows-x86_64")] windows: Release }
#[derive(Deserialize, Serialize, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
struct Release { url: String, signature: String }

fn parse(bytes: &[u8], origin: &str) -> Result<Manifest> {
    let m: Manifest = serde_json::from_slice(bytes).map_err(|_| ())?;
    version(&m.version)?;
    let r = &m.platforms.windows;
    if r.url != format!("{origin}/downloads/{}/WorktreeBoard-x64-setup.exe", m.version)
        || !(64..=4096).contains(&r.signature.len()) { return Err(()); }
    Ok(m)
}
async fn fetch(client: &Client, url: &str, limit: usize) -> Result<Vec<u8>> {
    let timeout = Duration::from_secs(if limit == LIMIT { 90 } else { 8 });
    let mut response = client.get(url).header("Cache-Control", "no-cache").timeout(timeout)
        .send().await.map_err(|_| ())?;
    if response.status() != 200 || response.url().as_str() != url
        || response.content_length().is_some_and(|n| n > limit as u64) { return Err(()); }
    let mut out = Vec::new();
    while let Some(bytes) = response.chunk().await.map_err(|_| ())? {
        if bytes.len() > limit - out.len() { return Err(()); }
        out.extend_from_slice(&bytes);
    }
    Ok(out)
}
// W5 の架空ドメイン専用。隔離 VM では固定位置の一時配布物に、通常と同じ署名検査を行う。
async fn obtain(client: &Client, path: &str, limit: usize) -> Result<Vec<u8>> {
    let fixture = root()?.join("offline-test");
    if !PERSONAL && enabled() && fixture.try_exists().map_err(|_| ())? {
        let file = fixture.join(path.strip_prefix('/').ok_or(())?);
        let info = fs::symlink_metadata(&file).map_err(|_| ())?;
        if !info.is_file() || info.len() > limit as u64 { return Err(()); }
        return fs::read(file).map_err(|_| ());
    }
    fetch(client, &format!("{}{path}", ORIGIN.ok_or(())?), limit).await
}
async fn latest(client: &Client) -> Result<Manifest> {
    let bytes = obtain(client, LATEST, 16384).await?;
    parse(&bytes, ORIGIN.ok_or(())?)
}

pub struct Package {
    manifest: Manifest,
    source: Option<Client>,
    // 署名検査から実行が終わるまで別の書き込みと削除を許さない。
    _lock: File,
    temp: tempfile::TempDir,
}
fn updater<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<Updater> {
    let endpoint = format!("{}{LATEST}", ORIGIN.ok_or(())?).parse().map_err(|_| ())?;
    app.updater_builder().pubkey(KEY.ok_or(())?).target("windows-x86_64")
        .endpoints(vec![endpoint]).map_err(|_| ())?
        .build().map_err(|_| ())
}
fn accept(updater: &Updater, manifest: Manifest, bytes: &[u8]) -> Result<Package> {
    if !enabled() || bytes.len() > LIMIT { return Err(()); }
    let update = updater.restore_update(serde_json::to_value(&manifest).map_err(|_| ())?)
        .map_err(|_| ())?.ok_or(())?;
    update.verify(bytes).map_err(|_| ())?;
    let temp = tempfile::tempdir().map_err(|_| ())?;
    let file = temp.path().join("setup.exe");
    fs::write(&file, bytes).map_err(|_| ())?;
    let lock = OpenOptions::new().read(true).share_mode(1).open(&file).map_err(|_| ())?;
    update.verify(&fs::read(&file).map_err(|_| ())?).map_err(|_| ())?;
    let powershell = PathBuf::from(env::var_os("SystemRoot").ok_or(())?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let info = Command::new(powershell).creation_flags(0x08000000).env("WTB_INSPECT", &file)
        .args(["-NoProfile", "-NonInteractive", "-Command",
            "$v=[Diagnostics.FileVersionInfo]::GetVersionInfo($env:WTB_INSPECT); Write-Output ($v.ProductName+'|'+$v.FileVersion+'|'+$v.Comments)"])
        .output().map_err(|_| ())?;
    let (product, channel) = if PERSONAL { ("Worktree Board", "personal") } else { ("Worktree Board Probe", "test") };
    let expected = format!("{product}|{}|{channel}-x64-{}", manifest.version, BINDING.ok_or(())?);
    if !info.status.success() || String::from_utf8_lossy(&info.stdout).trim() != expected { return Err(()); }
    Ok(Package { manifest, source: None, _lock: lock, temp })
}

impl Package {
    pub fn install(&self, check: String) -> Result<()> {
        let root = root()?;
        let old = current(&root)?;
        let new = self.manifest.version.clone();
        if version(&new)? <= version(&old)? { return Err(()); }
        // 控えを作っている間に撤回された場合も実行せず、現行版で再開する。
        if let Some(client) = &self.source {
            let latest = tauri::async_runtime::block_on(latest(client))?;
            if latest != self.manifest { return Err(()); }
        } else if !cfg!(test) { return Err(()); }
        let mut record = Journal { phase: Phase::Installing, old, new, check };
        record.mark(&root, Phase::Installing)?;
        let status = Command::new(self.temp.path().join("setup.exe")).arg("/UPDATE")
            .current_dir(self.temp.path()).status().map_err(|_| ())?;
        if !status.success() { return Err(()); }
        record.mark(&root, Phase::Prepared)
    }
}

fn wait(previous: u64) -> u64 {
    if previous >= PERIOD { 60 } else { (previous * 2).min(1800) }
}
pub fn start<R: tauri::Runtime>(app: &tauri::AppHandle<R>, actions: Sender<Action>) -> SyncSender<bool> {
    let (wake, rx) = mpsc::sync_channel(1);
    if !enabled() { return wake; }
    let Ok(updater) = updater(app) else { return wake };
    thread::spawn(move || {
        let Ok(client) = Client::builder().redirect(Policy::none()).https_only(true)
            .timeout(Duration::from_secs(90)).build() else { return };
        let mut cached: Option<std::sync::Arc<Package>> = None;
        let mut delay = PERIOD;
        let mut rejected = None;
        loop {
            let result = tauri::async_runtime::block_on(async {
                let manifest = latest(&client).await?;
                let root = root()?;
                let tag = version(&manifest.version)?;
                if tag <= version(&current(&root)?)? || Journal::load(&root)?.is_some_and(|j|
                    j.phase == Phase::Failed && j.new == manifest.version) {
                    cached = None;
                    return Ok(None);
                }
                if rejected.as_ref() == Some(&manifest) { return Err(()); }
                if !cached.as_ref().is_some_and(|p| p.manifest == manifest) {
                    cached = None;
                    let path = manifest.platforms.windows.url.strip_prefix(ORIGIN.ok_or(())?).ok_or(())?;
                    let bytes = obtain(&client, path, LIMIT).await?;
                    let Ok(mut package) = accept(&updater, manifest.clone(), &bytes) else {
                        rejected = Some(manifest);
                        return Err(());
                    };
                    package.source = Some(client.clone());
                    cached = Some(std::sync::Arc::new(package));
                }
                if latest(&client).await? != manifest { cached = None; return Err(()); }
                Ok(cached.clone())
            });
            delay = match result {
                Ok(Some(package)) => {
                    let (reply, done) = mpsc::channel();
                    if actions.send(Action::Install(package, reply)).is_err() { break; }
                    if done.recv().unwrap_or(false) { cached = None; PERIOD } else { 30 }
                }
                Ok(None) => PERIOD,
                Err(()) => { let _ = actions.send(Action::Unavailable); wait(delay) }
            };
            // 多重タブの起動・延長でダウンロードを重ねない。通信失敗中は待ち時間を優先する。
            let started = std::time::Instant::now();
            let remaining = Duration::from_secs(delay);
            loop {
                match rx.recv_timeout(remaining.saturating_sub(started.elapsed())) {
                    Ok(true) | Err(mpsc::RecvTimeoutError::Timeout) => break,
                    Ok(false) if delay == PERIOD && started.elapsed().as_secs() >= 30 => break,
                    Ok(false) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                }
            }
        }
    });
    wake
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore]
    fn verify_personal() {
        assert!(PERSONAL && enabled() && ORIGIN == Some("https://solo.example.invalid"));
        let out = PathBuf::from(env::var_os("WTB_TEST_HOSTING").unwrap());
        let data = fs::read(out.join("updates/stable/latest.json")).unwrap();
        let manifest = parse(&data, ORIGIN.unwrap()).unwrap();
        assert_eq!(manifest.version, "1.0.3");
        let app = tauri::test::mock_builder().plugin(tauri_plugin_updater::Builder::new().build())
            .build(tauri::generate_context!()).unwrap();
        let verifier = updater(app.handle()).unwrap();
        let mut bytes = fs::read(out.join("downloads/1.0.3/WorktreeBoard-x64-setup.exe")).unwrap();
        accept(&verifier, manifest.clone(), &bytes).unwrap();
        bytes[120] ^= 1;
        assert!(accept(&verifier, manifest, &bytes).is_err());
    }

    #[test]
    #[ignore]
    fn verify_fixture() {
        let name = env::var("WTB_PROBE_BUILD").unwrap();
        assert!(name.starts_with("w5-") && name.len() == 9 &&
            name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        fixture(&Path::new("out").join(name).join("input/0.0.2"));
    }

    // 通信を切った使い捨て VM 専用。通信の応答だけを同じビルドの読み取り専用領域から渡す。
    #[test]
    #[ignore]
    fn install_in_guest() {
        assert_eq!(env::var("USERNAME").unwrap(), "BoardProbe");
        assert!(Path::new(r"C:\Tests\guest.mjs").is_file() && enabled());
        let root = root().unwrap();
        assert_eq!(current(&root).unwrap(), "0.0.1");
        let step = |s: &str| fs::write(r"C:\Result\update.txt", s).unwrap();
        step("署名の確認");
        let mut candidate = fixture(Path::new(r"C:\Input\0.0.2"));
        candidate.source = Some(Client::new());
        step("取得後の撤回");
        let file = root.join("offline-test/updates/stable/latest.json");
        let current_manifest = fs::read(&file).unwrap();
        let signature = fs::read_to_string(r"C:\Input\0.0.1\BoardProbe-x64.exe.sig").unwrap();
        let withdrawn = serde_json::json!({"version":"0.0.1","platforms":{"windows-x86_64":{
            "url":"https://board.example.com/downloads/0.0.1/WorktreeBoard-x64-setup.exe","signature":signature}}});
        fs::write(&file, withdrawn.to_string()).unwrap();
        let client = candidate.source.as_ref().unwrap();
        assert_eq!(tauri::async_runtime::block_on(latest(client)).unwrap().version, "0.0.1");
        assert!(candidate.install("00000000-0000-0000-0000-000000000000".into()).is_err());
        assert!(!root.join(RECORD).exists() && !root.join("versions/0.0.2").exists());
        fs::write(&file, current_manifest).unwrap();
        drop(candidate);
        exercise(&root, step);
    }

    fn fixture(input: &Path) -> Package {
        let app = tauri::test::mock_builder().plugin(tauri_plugin_updater::Builder::new().build())
            .build(tauri::generate_context!()).unwrap();
        let verifier = updater(app.handle()).unwrap();

        let signature = fs::read_to_string(input.join("BoardProbe-x64.exe.sig")).unwrap();
        let body = serde_json::json!({"version":"0.0.2","platforms":{"windows-x86_64":{
            "url":"https://board.example.com/downloads/0.0.2/WorktreeBoard-x64-setup.exe","signature":signature}}});
        let manifest = parse(body.to_string().as_bytes(), ORIGIN.unwrap()).unwrap();
        let mut bytes = fs::read(input.join("BoardProbe-x64.exe")).unwrap();
        bytes[120] ^= 1;
        assert!(accept(&verifier, manifest.clone(), &bytes).is_err());
        bytes[120] ^= 1;
        let mut wrong = manifest.clone();
        wrong.version = "0.0.3".into();
        wrong.platforms.windows.url = wrong.platforms.windows.url.replace("0.0.2", "0.0.3");
        assert!(accept(&verifier, wrong, &bytes).is_err());
        accept(&verifier, manifest, &bytes).unwrap()
    }
    fn exercise(root: &Path, step: impl Fn(&str)) {
        step("常駐の開始");
        let (tx, rx) = mpsc::channel();
        let (notice, states) = mpsc::channel();
        let supervisor = thread::spawn(move || {
            crate::supervisor::supervise(rx, |s| { let _ = notice.send(s.to_owned()); });
        });
        let ready = || loop {
            let message = states.recv_timeout(Duration::from_secs(65)).unwrap();
            if message.starts_with("permits ") { continue; }
            step(&message);
            if message == "起動済み" { break; }
        };
        ready();
        thread::sleep(Duration::from_secs(2));
        step("自動確認と起動検査");
        let app = tauri::test::mock_builder().plugin(tauri_plugin_updater::Builder::new().build())
            .build(tauri::generate_context!()).unwrap();
        let _wake = start(app.handle(), tx.clone());
        ready();
        tx.send(Action::Quit).unwrap();
        supervisor.join().unwrap();
        assert_eq!(current(&root).unwrap(), "0.0.2");
        let confirmed = Journal::load(root).unwrap().unwrap();
        assert_eq!(confirmed.phase, Phase::Confirmed);

        // 展開後に候補の実行領域を使えなくなった状態だけを再現する。
        // 実データは操作せず、直前に確定した版と控えで再検査する。
        step("候補を起動できない場合の復帰");
        let mut broken = Journal { old: confirmed.new, new: "0.0.3".into(),
            check: confirmed.check, phase: Phase::Prepared };
        broken.mark(root, Phase::Prepared).unwrap();
        let (tx, rx) = mpsc::channel();
        let (report, ready) = mpsc::channel();
        let supervisor = thread::spawn(move || {
            crate::supervisor::supervise(rx, |s| { let _ = report.send(s.to_owned()); });
        });
        loop {
            let message = ready.recv_timeout(Duration::from_secs(55)).unwrap();
            step(&message);
            if message == "起動済み" { break; }
        }
        tx.send(Action::Quit).unwrap();
        supervisor.join().unwrap();
        assert_eq!(current(root).unwrap(), "0.0.2");
        assert_eq!(Journal::load(root).unwrap().unwrap().phase, Phase::Failed);
        assert!(recover(root, "0.0.2").unwrap().is_none());
        step("ok");
    }

    #[test]
    fn only_fixed_locations_and_versions() {
        for tag in ["1.0", "1.2.0-beta", "1.2.0+123", "01.0.0", "1.65536.0", "../1.2.3"] {
            assert!(version(tag).is_err());
        }
        let origin = "https://board.example.com";
        let mut manifest = serde_json::json!({"version":"0.0.2","platforms":{"windows-x86_64":{
            "url":format!("{origin}/downloads/0.0.2/WorktreeBoard-x64-setup.exe"),"signature":"a".repeat(96)}}});
        assert!(parse(manifest.to_string().as_bytes(), origin).is_ok());
        manifest["platforms"]["windows-x86_64"]["url"] = "https://other.example.com/".into();
        assert!(parse(manifest.to_string().as_bytes(), origin).is_err());
        assert_eq!((wait(PERIOD), wait(60), wait(1800)), (60,120,1800));
    }
    #[test]
    fn interruption_and_confirmation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let old = "0.0.2";
        let new = "0.0.3";
        atomic(root, MARKER, old).unwrap();
        let mut j = Journal { phase: Phase::Installing, old: old.into(), new: new.into(),
            check: "00000000-0000-0000-0000-000000000000".into() };
        j.mark(root, Phase::Installing).unwrap();
        assert_eq!(recover(root, old).unwrap().unwrap().phase, Phase::Returning);
        j.mark(root, Phase::Prepared).unwrap();
        assert_eq!(recover(root, old).unwrap().unwrap().phase, Phase::Testing);
        let mut failed = recover(root, old).unwrap().unwrap();
        assert_eq!(failed.phase, Phase::Returning);
        failed.confirm(root).unwrap();
        assert!(recover(root, old).unwrap().is_none());
        j.mark(root, Phase::Prepared).unwrap();
        recover(root, old).unwrap().unwrap().confirm(root).unwrap();
        assert_eq!(current(root).unwrap(), new);
        assert!(recover(root, new).unwrap().is_none());
        assert!(recover(root, old).is_err());
        // 版を確定した直後、処理記録を更新する前に親が終了した場合。
        j.mark(root, Phase::Testing).unwrap();
        assert!(recover(root, new).unwrap().is_none());
        assert_eq!(Journal::load(root).unwrap().unwrap().phase, Phase::Confirmed);
        atomic(root, RECORD, "{}").unwrap();
        assert!(recover(root, new).is_err());
        assert_eq!(current(root).unwrap(), new);
    }
}
