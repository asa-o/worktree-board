fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "list_places",
        "add_project",
        "edit_project",
        "read_place",
        "list_commits",
        "preview_integration",
        "apply_integration",
        "correct_report",
        "change_link",
        "change_question",
        "recheck_place",
        "pick_folder",
        "rescan",
        "retry_monitor",
        "startup_status",
        "change_startup",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).unwrap();
}
