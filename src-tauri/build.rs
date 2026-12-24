// L-4 — 앱 커맨드 ACL. AppManifest에 커맨드를 선언하면 모든 앱 커맨드가 capability
// 검사를 받는다: 기존 커맨드는 permissions/app-core.toml 세트로 이전과 같게 허용하고,
// 라이선스 커맨드만 필요한 창에 따로 연다(capabilities/license.json).
const COMMANDS: &[&str] = &[
    "load_store",
    "save_store",
    "get_data_dir",
    "set_data_dir",
    "set_autostart",
    "read_text_file",
    "open_data_dir",
    "write_text_file",
    "open_settings",
    "show_panel",
    "hide_panel",
    "show_search",
    "hide_search",
    "place_toast",
    "place_pick",
    "place_handles",
    "work_area",
    "monitors",
    "register_shortcuts",
    "qa_log",
    "qa_log_path",
    "window_ready",
    "save_conflict_copy",
    "list_snapshots",
    "restore_snapshot",
    "restore_backup",
    "store_health",
    "start_fresh",
    "retention_policy",
    "diag_log",
    "diagnostics_text",
    "copy_diagnostics",
    "quit_app",
    "get_entitlements",
    "activate_license",
    "deactivate_license",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
