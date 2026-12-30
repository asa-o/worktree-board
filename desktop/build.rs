use std::{fs, path::Path};

fn main() {
    // 確認用の小さなアイコン。試験成果物は Git の外に作る。
    let icon = Path::new("target/probe.ico");
    fs::create_dir_all(icon.parent().unwrap()).unwrap();
    if !icon.exists() {
        let mut ico = vec![0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0];
        for n in [1128u32, 22, 40, 16, 32, 0x00200001, 0, 1024, 0, 0, 0, 0] {
            ico.extend(n.to_le_bytes());
        }
        for y in 0..16 {
            for x in 0..16 {
                ico.extend(if (3..13).contains(&x) && [4, 8, 12].contains(&y) {
                    [255, 255, 255, 255]
                } else {
                    [111, 85, 18, 255]
                });
            }
        }
        ico.extend([0; 64]);
        fs::write(icon, ico).unwrap();
    }
    let windows = tauri_build::WindowsAttributes::new_without_app_manifest();
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows)).unwrap();
}
