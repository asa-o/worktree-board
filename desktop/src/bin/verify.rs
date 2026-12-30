use base64::{Engine, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};
use std::{env, error::Error, fs, process::Command};

fn decode(value: &str) -> Result<String, Box<dyn Error>> {
    Ok(String::from_utf8(STANDARD.decode(value.trim())?)?)
}

// W0 の読み取り専用の配布場所に限定。鍵を実行引数や配布ファイルから受け取らない。
fn run() -> Result<(), Box<dyn Error>> {
    let mut args = env::args().skip(1);
    let version = args.next().ok_or("版が必要です")?;
    let mode = args.next().ok_or("操作が必要です")?;
    if !matches!(version.as_str(), "0.0.1" | "0.0.2") || args.next().is_some() {
        return Err("未対応の試験版です".into());
    }
    let base = env::current_exe()?.parent().unwrap().join(&version);
    let file = base.join("BoardProbe-x64.exe");
    let key = PublicKey::decode(&decode(option_env!("W0_PUBLIC_KEY").ok_or("鍵なし")?)?)?;
    let sig = Signature::decode(&decode(&fs::read_to_string(base.join("BoardProbe-x64.exe.sig"))?)?)?;
    key.verify(&fs::read(&file)?, &sig, false)?;
    if !sig.trusted_comment().split('\t').any(|s| s == format!("version:{version}")) {
        return Err("署名した版が異なります".into());
    }
    match mode.as_str() {
        "check" => Ok(()),
        "install" if Command::new(&file).arg("/S").status()?.success() => Ok(()),
        // W0 の障害試験。自分で起動した新版の NSIS だけを切り替え直前で止める。
        "interrupt" if version == "0.0.2" => {
            let versions = std::path::PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("保存先なし")?)
                .join("Worktree Board 試験/versions");
            let pause = versions.join("pause");
            let checkpoint = versions.join("checkpoint");
            if checkpoint.exists() {
                return Err("試験済みです".into());
            }
            fs::File::create_new(&pause)?;
            let mut child = Command::new(&file).arg("/S").spawn()?;
            for _ in 0..600 {
                if child.try_wait()?.is_some() || checkpoint.exists() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            child.kill()?;
            child.wait()?;
            fs::remove_file(pause)?;
            fs::remove_file(checkpoint)?;
            Ok(())
        }
        _ => Err("導入できません".into()),
    }
}

fn main() {
    if run().is_err() {
        eprintln!("試験版の照合または導入に失敗しました。");
        std::process::exit(1);
    }
}
