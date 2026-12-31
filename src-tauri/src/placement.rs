use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use windows::Win32::{
    Foundation::{HWND, RECT},
    UI::WindowsAndMessaging::{
        GetWindowPlacement, IsWindowVisible, SetWindowPlacement, SW_SHOWMAXIMIZED, SW_SHOWNORMAL,
        WINDOWPLACEMENT, WPF_RESTORETOMAXIMIZED,
    },
};

// Windows の作業領域座標で保存し、復元も同じ API に任せる。左側の画面は負の座標になる。
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
struct Placement {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    maximized: bool,
}

impl Placement {
    fn valid(&self) -> bool {
        matches!(self.right.checked_sub(self.left), Some(320..=65535))
            && matches!(self.bottom.checked_sub(self.top), Some(360..=65535))
    }

    fn read(hwnd: HWND) -> Option<Self> {
        let mut state = WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        unsafe { GetWindowPlacement(hwnd, &mut state) }.ok()?;
        let rect = state.rcNormalPosition;
        let value = Self {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            maximized: state.showCmd == SW_SHOWMAXIMIZED.0 as u32
                || state.flags.0 & WPF_RESTORETOMAXIMIZED.0 != 0,
        };
        value.valid().then_some(value)
    }

    fn restore(self, hwnd: HWND) {
        let state = WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            showCmd: if self.maximized {
                SW_SHOWMAXIMIZED
            } else {
                SW_SHOWNORMAL
            }
            .0 as u32,
            rcNormalPosition: RECT {
                left: self.left,
                top: self.top,
                right: self.right,
                bottom: self.bottom,
            },
            ..Default::default()
        };
        // 画面構成が変わり完全に画面外になった場合も Windows が表示位置を補正する。
        let _ = unsafe { SetWindowPlacement(hwnd, &state) };
    }
}

#[derive(Default)]
pub struct WindowState {
    pending: Arc<Mutex<Option<Placement>>>,
}

fn path() -> Option<PathBuf> {
    let root = PathBuf::from(std::env::var_os("LOCALAPPDATA")?);
    root.is_absolute()
        .then(|| root.join("net.worktree-board.desktop").join("window.json"))
}

fn save(value: Placement) -> Option<()> {
    let path = path()?;
    fs::create_dir_all(path.parent()?).ok()?;
    let temp = path.with_extension("tmp");
    fs::write(&temp, serde_json::to_vec(&value).ok()?).ok()?;
    fs::rename(temp, path).ok()
}

// トレイ起動時は非表示を保ち、実際に開くときだけ復元する。
pub fn restore(hwnd: HWND) {
    if unsafe { IsWindowVisible(hwnd) }.as_bool() {
        return;
    }
    let value = path()
        .and_then(|p| fs::read(p).ok())
        .and_then(|data| serde_json::from_slice::<Placement>(&data).ok());
    if let Some(value) = value.filter(Placement::valid) {
        value.restore(hwnd);
    }
}

impl WindowState {
    pub fn record(&self, hwnd: HWND, flush: bool) {
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            return;
        }
        let Some(value) = Placement::read(hwnd) else {
            return;
        };
        let mut pending = self.pending.lock().unwrap();
        if flush {
            *pending = None;
            save(value);
        } else if pending.replace(value).is_none() {
            // ドラッグ中の連続イベントをまとめる。閉じる・終了の直前は待たずに保存する。
            let queue = self.pending.clone();
            tauri::async_runtime::spawn(async move {
                let mut last = value;
                loop {
                    tokio::time::sleep(Duration::from_millis(350)).await;
                    let mut pending = queue.lock().unwrap();
                    let Some(current) = *pending else { break };
                    if current == last {
                        *pending = None;
                        save(current);
                        break;
                    }
                    last = current;
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placement_bounds() {
        let value = Placement {
            left: -1366,
            top: -120,
            right: -300,
            bottom: 600,
            maximized: true,
        };
        assert!(value.valid());
        assert!(!Placement {
            right: -1500,
            ..value
        }
        .valid());
        assert!(!Placement {
            bottom: -100,
            ..value
        }
        .valid());
        assert!(!Placement {
            left: i32::MIN,
            right: i32::MAX,
            ..value
        }
        .valid());
    }
}
