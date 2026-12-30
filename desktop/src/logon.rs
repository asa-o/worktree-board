use std::env;
use windows_registry::{CURRENT_USER, Key, LOCAL_MACHINE};

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
pub const NAME: &str = if option_env!("WTB_RELEASE_PERSONAL").is_some() { "WorktreeBoard" } else { "WorktreeBoardW1" };

// Tauri の自動起動プラグインは状態照会に使う。書き込みは HKCU の自分の値だけに絞る。
fn read(root: &Key) -> Result<Option<String>, ()> {
    match root.open(RUN).and_then(|key| key.get_string(NAME)) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.code().0 as u32 == 0x80070002 => Ok(None),
        Err(_) => Err(()),
    }
}

fn command() -> Result<String, ()> {
    let path = env::current_exe().map_err(|_| ())?;
    #[cfg(test)]
    let path = path.with_file_name("worktree-board.exe");
    let value = format!("\"{}\" --logon", path.to_str().ok_or(())?);
    if value.encode_utf16().count() > 259 {
        return Err(());
    }
    Ok(value)
}

pub fn registered() -> Result<bool, ()> {
    if read(LOCAL_MACHINE)?.is_some() {
        return Err(());
    }
    match read(CURRENT_USER)? {
        None => Ok(false),
        Some(value) if value == command()? => Ok(true),
        Some(_) => Err(()),
    }
}

pub fn set(enable: bool) -> Result<(), ()> {
    if registered()? != enable {
        let key = CURRENT_USER.create(RUN).map_err(|_| ())?;
        if enable {
            key.set_string(NAME, command()?).map_err(|_| ())?;
        } else {
            key.remove_value(NAME).map_err(|_| ())?;
        }
    }
    (registered()? == enable).then_some(()).ok_or(())
}

// 無人導入・通常起動・修復では登録を変更しない。初回の対話起動でだけ尋ねる。
pub fn ask() -> Result<(), ()> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_DEFBUTTON2, MB_YESNO};
    if registered()? {
        return Ok(());
    }
    let message: Vec<u16> = "Windows へのログオン時に Worktree Board を起動しますか？\n通知領域のメニューから後で変更できます。\0".encode_utf16().collect();
    let title: Vec<u16> = "Worktree Board\0".encode_utf16().collect();
    // 両方とも末尾が NUL の固定文字列で、ダイアログが閉じるまで保持する。
    let decision = unsafe {
        MessageBoxW(std::ptr::null_mut(), message.as_ptr(), title.as_ptr(), MB_YESNO | MB_DEFBUTTON2)
    };
    if decision == IDYES {
        set(true)?;
    }
    Ok(())
}
