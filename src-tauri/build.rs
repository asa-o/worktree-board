fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "list_places",
        "add_project",
        "rescan",
        "retry_monitor",
        "startup_status",
        "change_startup",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).unwrap();
}
