use crate::engine::{CaptureView, DownloadManager};
use crate::models::{DiskUsage, Download, Settings};
use tauri::{Emitter, State};

#[tauri::command]
pub async fn list_downloads(mgr: State<'_, DownloadManager>) -> Result<Vec<Download>, String> {
    mgr.list()
}

#[tauri::command]
pub async fn add_download(
    mgr: State<'_, DownloadManager>,
    url: String,
    save_dir: Option<String>,
    file_name: Option<String>,
) -> Result<Download, String> {
    mgr.add(url, save_dir, file_name, Vec::new())
}

#[tauri::command]
pub async fn pause_download(mgr: State<'_, DownloadManager>, id: String) -> Result<(), String> {
    mgr.pause(&id)
}

#[tauri::command]
pub async fn resume_download(mgr: State<'_, DownloadManager>, id: String) -> Result<(), String> {
    mgr.resume(&id)
}

#[tauri::command]
pub async fn restart_download(mgr: State<'_, DownloadManager>, id: String) -> Result<(), String> {
    mgr.restart(&id).await
}

#[tauri::command]
pub async fn get_download_segments(
    mgr: State<'_, DownloadManager>,
    id: String,
) -> Result<Vec<crate::models::Segment>, String> {
    let d = mgr.get(&id)?.ok_or("download not found")?;
    Ok(d.segment_states)
}

#[tauri::command]
pub async fn set_download_speed_limit(
    mgr: State<'_, DownloadManager>,
    id: String,
    kbps: u64,
) -> Result<(), String> {
    mgr.set_speed_limit(&id, kbps)
}

#[tauri::command]
pub async fn set_download_url(
    mgr: State<'_, DownloadManager>,
    id: String,
    url: String,
) -> Result<(), String> {
    mgr.set_url(&id, &url)
}

#[tauri::command]
pub async fn move_in_queue(
    mgr: State<'_, DownloadManager>,
    id: String,
    direction: String,
) -> Result<(), String> {
    mgr.move_in_queue(&id, &direction)
}

#[tauri::command]
pub async fn schedule_download(
    mgr: State<'_, DownloadManager>,
    id: String,
    start_at: Option<i64>,
) -> Result<(), String> {
    mgr.schedule(&id, start_at).await
}

#[tauri::command]
pub async fn compute_checksum(mgr: State<'_, DownloadManager>, id: String) -> Result<String, String> {
    let d = mgr.get(&id)?.ok_or("download not found")?;
    let path = crate::engine::final_path(&d);
    tauri::async_runtime::spawn_blocking(move || {
        use sha2::{Digest, Sha256};
        let mut file = std::fs::File::open(&path).map_err(|e| format!("cannot open file: {e}"))?;
        let mut hasher = Sha256::new();
        std::io::copy(&mut file, &mut hasher).map_err(|e| e.to_string())?;
        Ok(format!("{:x}", hasher.finalize()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Add a host to the "always allow" capture list (skips the approval prompt).
#[tauri::command]
pub async fn allow_capture_host(
    mgr: State<'_, DownloadManager>,
    host: String,
) -> Result<Settings, String> {
    let host = host.trim().to_ascii_lowercase();
    if host.is_empty() {
        return Err("empty host".into());
    }
    let mut s = mgr.get_settings();
    if !s.capture_allowed_hosts.contains(&host) {
        s.capture_allowed_hosts.push(host);
    }
    mgr.update_settings(s)
}

/// Free bytes on the drive holding `dir` (or its nearest existing ancestor),
/// so the approval prompt can warn when a file won't fit.
#[tauri::command]
pub async fn disk_free(dir: String) -> Result<u64, String> {
    let mut p = std::path::Path::new(&dir);
    while !p.exists() {
        p = p.parent().ok_or("path not found")?;
    }
    fs2::free_space(p).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn regenerate_capture_token(
    mgr: State<'_, DownloadManager>,
) -> Result<Settings, String> {
    let mut s = mgr.get_settings();
    s.capture_token = uuid::Uuid::new_v4().simple().to_string();
    crate::capture::forget_extension_pairing();
    mgr.update_settings(s)
}

#[tauri::command]
pub fn extension_paired() -> bool {
    crate::capture::extension_paired()
}

#[tauri::command]
pub async fn list_pending_captures(
    mgr: State<'_, DownloadManager>,
) -> Result<Vec<CaptureView>, String> {
    Ok(mgr.list_pending_captures())
}

#[tauri::command]
pub async fn list_progress_tracked(mgr: State<'_, DownloadManager>) -> Result<Vec<String>, String> {
    Ok(mgr.list_progress_tracked())
}

#[tauri::command]
pub async fn fit_progress_window(mgr: State<'_, DownloadManager>, height: f64) -> Result<(), String> {
    mgr.fit_progress_window(height);
    Ok(())
}

/// "Open Apex" in the progress window: bring the main window back and
/// close the progress window, since the user is going to the full list.
#[tauri::command]
pub async fn open_main_window(
    app: tauri::AppHandle,
    mgr: State<'_, DownloadManager>,
) -> Result<(), String> {
    crate::show_main_window(&app);
    mgr.dismiss_progress();
    Ok(())
}

#[tauri::command]
pub async fn dismiss_progress(mgr: State<'_, DownloadManager>) -> Result<(), String> {
    mgr.dismiss_progress();
    Ok(())
}

#[tauri::command]
pub async fn resolve_capture(
    mgr: State<'_, DownloadManager>,
    id: String,
    approved: bool,
    save_dir: Option<String>,
    file_name: Option<String>,
) -> Result<Option<Download>, String> {
    mgr.resolve_capture(&id, approved, save_dir, file_name)
}

/// The main window is created hidden (`visible: false` in tauri.conf.json)
/// to avoid WebView2's opaque-white first paint flashing through the
/// transparent, rounded-corner window before the app's dark theme has
/// rendered. The frontend calls this once its first paint is done; a
/// `--autostart` launch stays hidden in the tray instead.
#[tauri::command]
pub async fn signal_frontend_ready(app: tauri::AppHandle) -> Result<(), String> {
    if !crate::launched_hidden() {
        crate::show_main_window(&app);
    }
    Ok(())
}

// --- Video grabber (yt-dlp) ---

#[tauri::command]
pub async fn ytdlp_status(app: tauri::AppHandle) -> Result<crate::ytdlp::ToolsStatus, String> {
    Ok(crate::ytdlp::status(&app).await)
}

#[tauri::command]
pub async fn ytdlp_check_update(
    app: tauri::AppHandle,
) -> Result<crate::ytdlp::UpdateCheck, String> {
    Ok(crate::ytdlp::check_update(&app).await)
}

#[tauri::command]
pub async fn install_ytdlp(app: tauri::AppHandle) -> Result<crate::ytdlp::ToolsStatus, String> {
    crate::ytdlp::install_ytdlp(&app).await
}

#[tauri::command]
pub async fn install_ffmpeg(app: tauri::AppHandle) -> Result<crate::ytdlp::ToolsStatus, String> {
    crate::ytdlp::install_ffmpeg(&app).await
}

#[tauri::command]
pub async fn install_deno(app: tauri::AppHandle) -> Result<crate::ytdlp::ToolsStatus, String> {
    crate::ytdlp::install_deno(&app).await
}

#[tauri::command]
pub async fn probe_video(
    app: tauri::AppHandle,
    url: String,
    use_browser_cookies: Option<bool>,
) -> Result<crate::ytdlp::VideoProbe, String> {
    crate::ytdlp::probe(&app, &url, use_browser_cookies.unwrap_or(false)).await
}

#[tauri::command]
pub async fn add_video(
    mgr: State<'_, DownloadManager>,
    hints: State<'_, crate::ytdlp::StreamHints>,
    url: String,
    title: String,
    ext: String,
    selector: String,
    save_dir: Option<String>,
    subtitle_lang: Option<String>,
) -> Result<Download, String> {
    let headers = hints.headers_for(url.trim());
    let d = mgr.add_video(url, title, ext, selector, save_dir, subtitle_lang, headers)?;
    // Grabbed videos (usually from the extension) follow captures into the
    // progress window.
    mgr.track_progress(&d);
    Ok(d)
}

#[tauri::command]
pub async fn execute_queue_action(action: String) -> Result<(), String> {
    #[cfg(windows)]
    match action.as_str() {
        "shutdown" => {
            std::process::Command::new("shutdown")
                .args(["/s", "/t", "5"])
                .spawn()
                .map_err(|e| e.to_string())?;
        }
        "hibernate" => {
            std::process::Command::new("shutdown")
                .args(["/h"])
                .spawn()
                .map_err(|e| e.to_string())?;
        }
        "sleep" => {
            std::process::Command::new("rundll32.exe")
                .args(["powrprof.dll,SetSuspendState", "0,1,0"])
                .spawn()
                .map_err(|e| e.to_string())?;
        }
        _ => {}
    }
    #[cfg(not(windows))]
    let _ = action;
    Ok(())
}

#[tauri::command]
pub async fn remove_download(
    mgr: State<'_, DownloadManager>,
    id: String,
    delete_file: bool,
) -> Result<(), String> {
    mgr.remove(&id, delete_file).await
}

#[tauri::command]
pub async fn pause_all(mgr: State<'_, DownloadManager>) -> Result<(), String> {
    for d in mgr.list()? {
        if matches!(
            d.status,
            crate::models::DownloadStatus::Downloading | crate::models::DownloadStatus::Queued
        ) {
            let _ = mgr.pause(&d.id);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn resume_all(mgr: State<'_, DownloadManager>) -> Result<(), String> {
    for d in mgr.list()? {
        if matches!(
            d.status,
            crate::models::DownloadStatus::Paused | crate::models::DownloadStatus::Failed
        ) {
            let _ = mgr.resume(&d.id);
        }
    }
    Ok(())
}

/// Ids of completed downloads whose file is gone while its folder still
/// exists (#33), for the "File missing" marker and "Remove missing".
#[tauri::command]
pub async fn missing_files(mgr: State<'_, DownloadManager>) -> Result<Vec<String>, String> {
    mgr.missing_files()
}

/// Whether this copy may update itself. Distro packages (AUR) are built with
/// APEX_DISABLE_UPDATER set and are updated by the package manager, and on
/// Linux only an AppImage can replace itself (a .deb install cannot).
#[tauri::command]
pub fn updater_enabled() -> bool {
    if option_env!("APEX_DISABLE_UPDATER").is_some_and(|v| !v.is_empty()) {
        return false;
    }
    // The updater runs an installer, which would leave a portable copy
    // behind and install a second one; portable updates are manual.
    if crate::portable_dir().is_some() {
        return false;
    }
    cfg!(not(target_os = "linux")) || std::env::var_os("APPIMAGE").is_some()
}

/// Resume every failed download, and only those. Distinct from `resume_all`:
/// after a network drop the user wants the casualties retried without
/// un-pausing the downloads they stopped on purpose.
#[tauri::command]
pub async fn retry_failed(mgr: State<'_, DownloadManager>) -> Result<(), String> {
    for d in mgr.list()? {
        if d.status == crate::models::DownloadStatus::Failed {
            let _ = mgr.resume(&d.id);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn open_download(mgr: State<'_, DownloadManager>, id: String) -> Result<(), String> {
    mgr.open_file(&id)
}

#[tauri::command]
pub async fn show_in_folder(mgr: State<'_, DownloadManager>, id: String) -> Result<(), String> {
    mgr.show_in_folder(&id)
}

/// Show apex.log in the file manager (for attaching to bug reports), or the
/// data folder if nothing has been logged yet.
#[tauri::command]
pub fn open_log_folder() -> Result<(), String> {
    let log = crate::diag::path().ok_or("the log isn't set up yet")?;
    if log.exists() {
        tauri_plugin_opener::reveal_item_in_dir(log).map_err(|e| e.to_string())
    } else {
        let dir = log.parent().ok_or("no data folder")?.to_path_buf();
        tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn get_settings(mgr: State<'_, DownloadManager>) -> Result<Settings, String> {
    Ok(mgr.get_settings())
}

#[tauri::command]
pub async fn update_settings(
    app: tauri::AppHandle,
    mgr: State<'_, DownloadManager>,
    settings: Settings,
) -> Result<Settings, String> {
    let saved = mgr.update_settings(settings)?;
    crate::apply_autostart(&app, saved.launch_at_startup);
    crate::apply_hotkeys(&app, saved.global_hotkeys);
    Ok(saved)
}

/// UI flags the frontend may read and write; anything else is refused.
const UI_KEYS: [&str; 3] = ["lastSeenVersion", "showWhatsNew", "theme"];

fn check_ui_key(key: &str) -> Result<(), String> {
    if UI_KEYS.contains(&key) {
        Ok(())
    } else {
        Err(format!("unknown UI key: {key}"))
    }
}

#[tauri::command]
pub async fn get_ui_value(
    mgr: State<'_, DownloadManager>,
    key: String,
) -> Result<Option<String>, String> {
    check_ui_key(&key)?;
    Ok(mgr.get_ui_value(&key))
}

#[tauri::command]
pub async fn set_ui_value(
    app: tauri::AppHandle,
    mgr: State<'_, DownloadManager>,
    key: String,
    value: Option<String>,
) -> Result<(), String> {
    check_ui_key(&key)?;
    if key == "theme" && !matches!(value.as_deref(), None | Some("automatic" | "dark" | "light")) {
        return Err("Неизвестная тема оформления".into());
    }
    mgr.set_ui_value(&key, value.as_deref())?;
    if key == "theme" {
        let _ = app.emit("theme:changed", value);
    }
    Ok(())
}

#[tauri::command]
pub async fn get_disk_usage(mgr: State<'_, DownloadManager>) -> Result<DiskUsage, String> {
    let dir = mgr.get_settings().download_dir;
    let path = std::path::Path::new(&dir);
    let probe = if path.exists() {
        path.to_path_buf()
    } else {
        std::env::temp_dir()
    };
    let total = fs2::total_space(&probe).map_err(|e| e.to_string())?;
    let free = fs2::free_space(&probe).map_err(|e| e.to_string())?;
    let label = probe
        .components()
        .next()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .unwrap_or_else(|| "Disk".into());
    Ok(DiskUsage {
        used_bytes: total.saturating_sub(free),
        total_bytes: total,
        label,
    })
}
