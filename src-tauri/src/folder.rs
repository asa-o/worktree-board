use std::sync::atomic::{AtomicBool, Ordering};
use windows::{
    core::{w, HRESULT},
    Win32::{
        Foundation::{ERROR_CANCELLED, HWND},
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED,
        },
        UI::Shell::{
            FileOpenDialog, IFileOpenDialog, FOS_DONTADDTORECENT, FOS_FORCEFILESYSTEM,
            FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
        },
    },
};

static OPEN: AtomicBool = AtomicBool::new(false);
const FAILED: &str = "フォルダを選択できません。ローカルの絶対パスを直接入力してください。";

#[tauri::command]
pub async fn pick_folder(window: tauri::WebviewWindow) -> Result<Option<String>, &'static str> {
    let owner = window.hwnd().map_err(|_| FAILED)?.0 as isize;
    if OPEN.swap(true, Ordering::AcqRel) {
        return Err("フォルダ選択画面がすでに開いています。");
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        // 同じスレッドで COM を初期化し、ダイアログと取得した文字列を解放する。
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
            let result = select(HWND(owner as _));
            CoUninitialize();
            result
        }
    })
    .await;
    OPEN.store(false, Ordering::Release);
    let path = result.map_err(|_| FAILED)?.map_err(|_| FAILED)?;
    if let Some(ref value) = path {
        let bytes = value.as_bytes();
        if !matches!(bytes, [b'a'..=b'z' | b'A'..=b'Z', b':', b'\\', ..])
            || value.encode_utf16().count() > 4096
        {
            return Err(FAILED);
        }
    }
    Ok(path)
}

unsafe fn select(owner: HWND) -> windows::core::Result<Option<String>> {
    let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
    dialog.SetTitle(w!("Git リポジトリのルートフォルダを選択"))?;
    dialog.SetOptions(
        dialog.GetOptions()?
            | FOS_PICKFOLDERS
            | FOS_FORCEFILESYSTEM
            | FOS_PATHMUSTEXIST
            | FOS_NOCHANGEDIR
            | FOS_DONTADDTORECENT,
    )?;
    if let Err(error) = dialog.Show(Some(owner)) {
        if error.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
            return Ok(None);
        }
        return Err(error);
    }
    let name = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
    let path = name.to_string();
    CoTaskMemFree(Some(name.0.cast()));
    Ok(Some(path?))
}
