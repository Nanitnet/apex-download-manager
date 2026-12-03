mod capture;
mod commands;
mod diag;
mod db;
mod engine;
mod models;
#[cfg(windows)]
mod pin_icon;
mod ytdlp;

use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::window::{ProgressBarState, ProgressBarStatus};
use tauri::{Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;

use engine::DownloadManager;

pub(crate) fn show_main_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Ctrl+Shift+Alt+P: pause everything running, or resume everything paused.
/// Three modifiers on purpose: Ctrl+Alt alone is AltGr on many keyboard
/// layouts, where it types characters.
fn hotkey_pause() -> tauri_plugin_global_shortcut::Shortcut {
    use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};
    Shortcut::new(
        Some(Modifiers::CONTROL | Modifiers::SHIFT | Modifiers::ALT),
        Code::KeyP,
    )
}

/// Ctrl+Shift+Alt+A: bring Apex up with Add URL open (it pre-fills a copied link).
fn hotkey_add() -> tauri_plugin_global_shortcut::Shortcut {
    use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};
    Shortcut::new(
        Some(Modifiers::CONTROL | Modifiers::SHIFT | Modifiers::ALT),
        Code::KeyA,
    )
}

/// Register or drop the global hotkeys to match the setting. A key another
/// app already owns just fails to register; Apex carries on without it.
pub(crate) fn apply_hotkeys(app: &tauri::AppHandle, enabled: bool) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let gs = app.global_shortcut();
    for key in [hotkey_pause(), hotkey_add()] {
        let registered = gs.is_registered(key);
        let _ = match (enabled, registered) {
            (true, false) => gs.register(key),
            (false, true) => gs.unregister(key),
            _ => Ok(()),
        };
    }
}

/// Pause if anything is running or waiting, otherwise resume what's paused.
fn toggle_pause_all(app: &tauri::AppHandle) {
    use models::DownloadStatus as S;
    let mgr = app.state::<DownloadManager>();
    let Ok(list) = mgr.list() else { return };
    let busy = list
        .iter()
        .any(|d| matches!(d.status, S::Downloading | S::Queued));
    for d in list {
        if busy && matches!(d.status, S::Downloading | S::Queued) {
            let _ = mgr.pause(&d.id);
        } else if !busy && matches!(d.status, S::Paused | S::Failed) {
            let _ = mgr.resume(&d.id);
        }
    }
}

fn on_hotkey(
    app: &tauri::AppHandle,
    key: &tauri_plugin_global_shortcut::Shortcut,
    event: tauri_plugin_global_shortcut::ShortcutEvent,
) {
    if event.state() != tauri_plugin_global_shortcut::ShortcutState::Pressed {
        return;
    }
    if *key == hotkey_pause() {
        toggle_pause_all(app);
    } else if *key == hotkey_add() {
        show_main_window(app);
        let _ = app.emit("hotkey:add-url", ());
    }
}

/// Decides when a clipboard change is a new download link worth offering
/// (#37). The old loop treated launch, and any failed read (the clipboard is
/// briefly locked while a browser closes, or under Remote Desktop), as a
/// change, so a link copied long ago kept popping up again.
struct ClipboardWatch {
    last: String,
    offered: std::collections::HashSet<String>,
}

impl ClipboardWatch {
    /// `initial` is what the clipboard held at launch; it counts as seen.
    fn new(initial: Option<String>) -> Self {
        Self {
            last: initial.unwrap_or_default(),
            offered: std::collections::HashSet::new(),
        }
    }

    /// Feed one clipboard read (`None` when it could not be read). Returns the
    /// link to offer, at most once per link per session.
    fn observe(
        &mut self,
        read: Option<String>,
        downloadable: impl Fn(&str) -> bool,
    ) -> Option<String> {
        // An unreadable clipboard is not an empty one: keep what we last saw.
        let text = read?;
        if text == self.last {
            return None;
        }
        self.last = text;
        let url = self.last.trim();
        (downloadable(&self.last) && self.offered.insert(url.to_string())).then(|| url.to_string())
    }
}

/// One pass over the download list, feeding both the tray tooltip and the
/// taskbar progress bar.
#[derive(Default, PartialEq, Debug)]
struct QueueSummary {
    /// Downloading or merging right now.
    active: usize,
    queued: usize,
    paused: usize,
    /// Byte totals across in-flight downloads whose length is known. A server
    /// that sends no content-length, or a video mid-merge, still counts as
    /// in-flight but is left out of the ratio - otherwise it would drag the
    /// bar towards zero for the whole transfer.
    known_total: u64,
    known_done: u64,
}

impl QueueSummary {
    fn of(list: &[models::Download]) -> Self {
        use models::DownloadStatus::*;
        let mut s = Self::default();
        for d in list {
            match d.status {
                Downloading | Pausing | Merging => s.active += 1,
                Queued => {
                    s.queued += 1;
                    continue;
                }
                Paused => s.paused += 1,
                Completed | Failed => continue,
            }
            if d.size_bytes > 0 {
                s.known_total += d.size_bytes;
                s.known_done += d.downloaded_bytes.min(d.size_bytes);
            }
        }
        s
    }

    fn tooltip(&self) -> String {
        match (self.active, self.queued) {
            (0, 0) => "Apex Download Manager".to_string(),
            (a, 0) => format!("Apex · загружается: {a}"),
            (a, q) => format!("Apex · загружается: {a}, в очереди: {q}"),
        }
    }

    /// State for the Windows taskbar button. Paused work keeps the bar up in
    /// amber so a minimised window still admits there is something unfinished;
    /// once nothing is in flight the bar is hidden rather than left at 100%.
    ///
    /// Deliberately never `Error`: a failed download stays failed until the
    /// user acts on it, and Windows holds the button red for exactly as long
    /// as the state is set, so one dead link would leave the taskbar shouting
    /// indefinitely. Failures surface in the row and the notification instead.
    fn progress_bar(&self) -> ProgressBarState {
        if self.active == 0 && self.paused == 0 {
            return ProgressBarState {
                status: Some(ProgressBarStatus::None),
                progress: None,
            };
        }
        let percent = (self.known_total > 0)
            .then(|| (self.known_done.saturating_mul(100) / self.known_total).min(100));
        let status = match (self.active, percent) {
            // Everything in flight is paused.
            (0, _) => ProgressBarStatus::Paused,
            // Running, but nothing reported a size to measure against.
            (_, None) => ProgressBarStatus::Indeterminate,
            _ => ProgressBarStatus::Normal,
        };
        ProgressBarState {
            status: Some(status),
            progress: percent,
        }
    }
}

/// Register or remove the OS launch-at-sign-in entry to match the setting.
/// Errors are ignored: disabling an entry that was never registered fails
/// harmlessly, and a failed enable will be retried on the next app start.
/// Dev builds must never touch the OS entry: enable() rewrites the registered
/// path to the current exe, so a `tauri dev` run would hijack the installed
/// app's entry and boot the debug build from the repo instead.
pub(crate) fn apply_autostart(app: &tauri::AppHandle, enabled: bool) {
    if cfg!(debug_assertions) {
        return;
    }
    use tauri_plugin_autostart::ManagerExt;
    let autolaunch = app.autolaunch();
    let _ = if enabled {
        autolaunch.enable()
    } else {
        autolaunch.disable()
    };
    #[cfg(target_os = "linux")]
    if enabled {
        quote_linux_autostart_exec(app);
    }
}

/// The autostart plugin writes `Exec=<path> --autostart` unquoted, and the
/// AppImage's file name has spaces ("Apex Download Manager_1.1.0_amd64.AppImage"),
/// so the session would try to run ".../Apex" and nothing starts. Rewrite the
/// Exec line with the path quoted per the Desktop Entry spec.
#[cfg(target_os = "linux")]
fn quote_linux_autostart_exec(app: &tauri::AppHandle) {
    let Some(home) = std::env::var_os("HOME") else {
        return;
    };
    let file = std::path::Path::new(&home)
        .join(".config/autostart")
        .join(format!("{}.desktop", app.package_info().name));
    let target = match std::env::var_os("APPIMAGE") {
        Some(p) => std::path::PathBuf::from(p),
        None => match std::env::current_exe() {
            Ok(p) => p,
            Err(_) => return,
        },
    };
    let Ok(text) = std::fs::read_to_string(&file) else {
        return;
    };
    let exec = format!("Exec={} --autostart", desktop_exec_arg(&target.to_string_lossy()));
    let fixed: Vec<String> = text
        .lines()
        .map(|l| if l.starts_with("Exec=") { exec.clone() } else { l.to_string() })
        .collect();
    let _ = std::fs::write(&file, fixed.join("\n") + "\n");
}

/// One Exec argument, quoted per the Desktop Entry spec: inside double quotes
/// `"`, `` ` ``, `$` and `\` take a backslash, then the value's own escaping
/// doubles every backslash; `%` becomes `%%` so it isn't read as a field code.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn desktop_exec_arg(arg: &str) -> String {
    let mut out = String::from("\"");
    for c in arg.chars() {
        match c {
            '"' | '`' | '$' => {
                out.push_str("\\\\");
                out.push(c);
            }
            '\\' => out.push_str("\\\\\\\\"),
            '%' => out.push_str("%%"),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// `--autostart` is what the OS passes at sign-in; `--minimized` is the same
/// behavior for users (shortcuts, scripts, distro packages): start in the
/// tray without showing the window.
pub(crate) fn starts_hidden<S: AsRef<str>>(args: &[S]) -> bool {
    args.iter()
        .any(|a| matches!(a.as_ref(), "--autostart" | "--minimized"))
}

pub(crate) fn launched_hidden() -> bool {
    starts_hidden(&std::env::args().collect::<Vec<_>>())
}

const HELP: &str = "\
Apex Download Manager

Usage: apex-download-manager [OPTIONS]

Options:
  --minimized    Start in the system tray without opening the window
  --help, -h     Show this help and exit
  --version, -V  Show the version and exit

Portable mode: put an empty file named 'portable' next to the program
and Apex keeps its downloads list, settings and tools in a 'data' folder
beside it. Updates are then manual (download the new zip).
";

/// Handles `--help`/`--version` before any window or plugin starts. Release
/// builds on Windows have no console, so attach to the parent's (the shell
/// that ran us) for the text to show up.
fn handle_info_flags() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let text = if args.iter().any(|a| a == "--help" || a == "-h") {
        HELP.to_string()
    } else if args.iter().any(|a| a == "--version" || a == "-V") {
        format!("Apex Download Manager {}\n", env!("CARGO_PKG_VERSION"))
    } else {
        return;
    };
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
        let _ = AttachConsole(ATTACH_PARENT_PROCESS);
    }
    use std::io::Write;
    let mut out = std::io::stdout();
    // The shell printed its prompt before we attached; start on a fresh
    // line so the text doesn't run into it.
    let _ = write!(out, "\n{text}");
    let _ = out.flush();
    std::process::exit(0);
}

/// `data/` next to the executable, when a `portable` marker file sits
/// beside it.
pub(crate) fn portable_dir() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    dir.join("portable").is_file().then(|| dir.join("data"))
}

/// Where the database and tools live: `data/` beside the exe in portable
/// mode, otherwise the per-user app data folder.
pub(crate) fn data_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    if let Some(dir) = portable_dir() {
        return Ok(dir);
    }
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// Drives the kill-and-resume test (scripts/crash-resume-test.mjs): the first
/// start adds the test URL, every later start resumes it, exactly like a user
/// pressing Resume after a crash. Compiled only with `--features crash-test`.
#[cfg(feature = "crash-test")]
fn crash_test_hook(mgr: &DownloadManager) {
    let Ok(url) = std::env::var("APEX_CRASH_TEST_URL") else { return };
    let dir = std::env::var("APEX_CRASH_TEST_DIR").ok();
    let existing = mgr
        .list()
        .unwrap_or_default()
        .into_iter()
        .find(|d| d.url == url);
    let result = match existing {
        Some(d) if d.status == models::DownloadStatus::Completed => Ok(()),
        Some(d) => mgr.resume(&d.id),
        None => mgr.add(url, dir, None, Vec::new()).map(|_| ()),
    };
    if let Err(e) = result {
        eprintln!("crash-test hook: {e}");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    handle_info_flags();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // Second launch: surface the existing window instead. A launch
            // carrying --autostart is the OS starting us at sign-in, not the
            // user asking for the window, so leave it in the tray.
            if !starts_hidden(&args) {
                show_main_window(app);
            }
        }))
        // The capture prompt (and the progress window, same rules) must NOT
        // have its state restored: it manages its own size (auto-fits
        // content) and visibility (Rust shows it per capture) - a session
        // that ended with it hidden would otherwise
        // resurrect every future prompt invisible and mis-sized.
        //
        // VISIBLE is dropped from the flags for the same reason, for every
        // window: visibility is decided here, not by whatever the last session
        // happened to end on. The main window is created hidden and shown once
        // the frontend reports its first paint, and an --autostart launch stays
        // in the tray. Restoring a saved `visible: true` broke both - it popped
        // the window open at sign-in whenever the previous session ended with
        // it on screen, and un-hid it before WebView2 had painted, which is the
        // white flash `visible: false` exists to prevent.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        & !tauri_plugin_window_state::StateFlags::VISIBLE,
                )
                .with_denylist(&["capture", "progress"])
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(on_hotkey)
                .build(),
        )
        .setup(|app| {
            let manager = DownloadManager::new(app.handle().clone())
                .map_err(|e| format!("failed to init download engine: {e}"))?;
            app.manage(manager);
            // Memory-only jar for browser cookies handed over with /grab.
            app.manage(ytdlp::GrabCookieJar::default());
            // Memory-only headers for streams the extension sniffed.
            app.manage(ytdlp::StreamHints::default());

            // Browser-extension capture endpoint (127.0.0.1 only).
            capture::start(app.handle().clone());

            // The limiter was built from the plain global limit; fold in the
            // bandwidth-scheduler window before anything downloads.
            app.state::<DownloadManager>().apply_scheduler_limit();

            #[cfg(feature = "crash-test")]
            crash_test_hook(&app.state::<DownloadManager>());

            // Keep the OS launch-at-sign-in entry in sync with the setting -
            // also repairs the registry path after the app moves or updates.
            apply_autostart(
                app.handle(),
                app.state::<DownloadManager>().get_settings().launch_at_startup,
            );
            apply_hotkeys(
                app.handle(),
                app.state::<DownloadManager>().get_settings().global_hotkeys,
            );

            // Old MSI installs left taskbar pins pointing at an icon each
            // update deletes; point them back at our exe.
            #[cfg(windows)]
            pin_icon::repair();
            ytdlp::sweep_stale_cookie_files();

            // --- System tray: keep downloads alive with the window closed ---
            let show = MenuItem::with_id(app, "show", "Открыть Apex", true, None::<&str>)?;
            let pause_all = MenuItem::with_id(app, "pause_all", "Приостановить все", true, None::<&str>)?;
            let resume_all =
                MenuItem::with_id(app, "resume_all", "Возобновить все", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "quit", "Выйти из Apex", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &pause_all, &resume_all, &sep, &quit])?;
            TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Apex Download Manager")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    let mgr = app.state::<DownloadManager>();
                    match event.id.as_ref() {
                        "show" => show_main_window(app),
                        "pause_all" => {
                            if let Ok(list) = mgr.list() {
                                for d in list {
                                    if matches!(
                                        d.status,
                                        models::DownloadStatus::Downloading
                                            | models::DownloadStatus::Queued
                                    ) {
                                        let _ = mgr.pause(&d.id);
                                    }
                                }
                            }
                        }
                        "resume_all" => {
                            if let Ok(list) = mgr.list() {
                                for d in list {
                                    if matches!(
                                        d.status,
                                        models::DownloadStatus::Paused
                                            | models::DownloadStatus::Failed
                                    ) {
                                        let _ = mgr.resume(&d.id);
                                    }
                                }
                            }
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            // --- Scheduler tick: start due downloads, apply bandwidth window ---
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(15)).await;
                    let mgr = handle.state::<DownloadManager>();
                    mgr.promote_queued();
                    mgr.apply_scheduler_limit();
                }
            });

            // --- Tray tooltip + taskbar progress: how far along the queue is ---
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut last_tip = String::new();
                loop {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    let summary = handle
                        .state::<DownloadManager>()
                        .list()
                        .map(|list| QueueSummary::of(&list))
                        .unwrap_or_default();

                    let tip = summary.tooltip();
                    if tip != last_tip {
                        if let Some(tray) = handle.tray_by_id("main-tray") {
                            let _ = tray.set_tooltip(Some(tip.as_str()));
                        }
                        last_tip = tip;
                    }

                    // Set every tick rather than only on change. The window
                    // has no taskbar button while it sits hidden in the tray,
                    // and a diff against the last value would never push the
                    // state again once it comes back. Pushing every tick
                    // restores the bar within 2s of the window reappearing
                    // (verified by hiding to the tray mid-download), and a
                    // value the button already has costs one call at 0.5 Hz
                    // and changes nothing on screen.
                    if let Some(w) = handle.get_webview_window("main") {
                        let _ = w.set_progress_bar(summary.progress_bar());
                    }
                }
            });

            // --- Clipboard watcher: offer to grab copied download URLs ---
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                // Whatever is already on the clipboard at launch was copied
                // before Apex started; it is not a new copy to offer.
                let mut watch = ClipboardWatch::new(handle.clipboard().read_text().ok());
                loop {
                    tokio::time::sleep(Duration::from_millis(1500)).await;
                    let settings = handle.state::<DownloadManager>().get_settings();
                    if !settings.watch_clipboard {
                        continue;
                    }
                    // Settings-aware so a file type the user routed to a
                    // category is offered like any other known type.
                    let read = handle.clipboard().read_text().ok();
                    if let Some(url) =
                        watch.observe(read, |t| models::is_downloadable_url(t, &settings))
                    {
                        let _ = handle.emit("clipboard:url", url);
                    }
                }
            });

            Ok(())
        })
        // Closing the window hides to tray; downloads keep running. Quit via tray.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                if window.label() == "main" {
                    window.state::<DownloadManager>().show_progress_for_active();
                }
            }
            // Minimizing the main window (title bar, taskbar, Win+D) swaps in
            // the progress window; bringing it back swaps it out again.
            if window.label() == "main" {
                let mgr = window.state::<DownloadManager>();
                match event {
                    tauri::WindowEvent::Resized(_) => {
                        if window.is_minimized().unwrap_or(false) {
                            mgr.show_progress_for_active();
                        } else {
                            mgr.hide_progress_after_restore();
                        }
                    }
                    tauri::WindowEvent::Focused(true) => mgr.hide_progress_after_restore(),
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_downloads,
            commands::add_download,
            commands::pause_download,
            commands::resume_download,
            commands::restart_download,
            commands::get_download_segments,
            commands::schedule_download,
            commands::move_in_queue,
            commands::set_download_url,
            commands::set_download_speed_limit,
            commands::remove_download,
            commands::pause_all,
            commands::resume_all,
            commands::retry_failed,
            commands::missing_files,
            commands::updater_enabled,
            commands::extension_paired,
            commands::open_download,
            commands::show_in_folder,
            commands::open_log_folder,
            commands::get_settings,
            commands::update_settings,
            commands::get_ui_value,
            commands::set_ui_value,
            commands::get_disk_usage,
            commands::compute_checksum,
            commands::execute_queue_action,
            commands::regenerate_capture_token,
            commands::allow_capture_host,
            commands::disk_free,
            commands::resolve_capture,
            commands::list_pending_captures,
            commands::list_progress_tracked,
            commands::dismiss_progress,
            commands::fit_progress_window,
            commands::open_main_window,
            commands::ytdlp_status,
            commands::ytdlp_check_update,
            commands::install_ytdlp,
            commands::install_ffmpeg,
            commands::install_deno,
            commands::probe_video,
            commands::add_video,
            commands::signal_frontend_ready,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use models::{Download, DownloadStatus};

    #[test]
    fn hidden_launch_flags() {
        assert!(starts_hidden(&["apex", "--autostart"]));
        assert!(starts_hidden(&["apex", "--minimized"]));
        assert!(!starts_hidden(&["apex"]));
        assert!(!starts_hidden(&["apex", "--minimize"]));
    }

    #[test]
    fn desktop_exec_arg_quotes_spaces_and_escapes() {
        assert_eq!(
            desktop_exec_arg("/home/u/Apex Download Manager_1.1.0_amd64.AppImage"),
            "\"/home/u/Apex Download Manager_1.1.0_amd64.AppImage\""
        );
        assert_eq!(desktop_exec_arg("/a/$b"), "\"/a/\\\\$b\"");
        assert_eq!(desktop_exec_arg("/a/50%"), "\"/a/50%%\"");
        assert_eq!(desktop_exec_arg("/a\\b"), "\"/a\\\\\\\\b\"");
    }

    fn dl(status: DownloadStatus, size_bytes: u64, downloaded_bytes: u64) -> Download {
        Download {
            id: "id".into(),
            name: "f.bin".into(),
            url: "https://example.com/f.bin".into(),
            file_type: "other".into(),
            size_bytes,
            downloaded_bytes,
            progress: 0.0,
            speed_bytes_per_sec: 0,
            eta_seconds: 0,
            status,
            segments: 1,
            modified_at: 0,
            save_path: String::new(),
            supports_ranges: true,
            error: None,
            created_at: 0,
            start_at: None,
            kind: "http".into(),
            speed_limit_kbps: 0,
            video_format: None,
            etag: None,
            last_modified: None,
            segment_states: Vec::new(),
            request_headers: Vec::new(),
            queue_order: None,
            subtitle_lang: None,
        }
    }

    /// ProgressBarStatus is a foreign enum with no PartialEq, so compare on a
    /// label instead of the value itself.
    fn bar(list: &[Download]) -> (&'static str, Option<u64>) {
        let s = QueueSummary::of(list).progress_bar();
        let label = match s.status {
            Some(ProgressBarStatus::None) => "none",
            Some(ProgressBarStatus::Normal) => "normal",
            Some(ProgressBarStatus::Indeterminate) => "indeterminate",
            Some(ProgressBarStatus::Paused) => "paused",
            Some(ProgressBarStatus::Error) => "error",
            _ => "unset",
        };
        (label, s.progress)
    }

    #[test]
    fn idle_hides_the_taskbar_bar() {
        let list = [
            dl(DownloadStatus::Completed, 100, 100),
            dl(DownloadStatus::Failed, 100, 20),
        ];
        assert_eq!(bar(&list), ("none", None));
        assert_eq!(QueueSummary::of(&list).tooltip(), "Apex Download Manager");
    }

    #[test]
    fn running_downloads_aggregate_by_bytes() {
        // 25 of 100 plus 75 of 300 is 100 of 400.
        let list = [
            dl(DownloadStatus::Downloading, 100, 25),
            dl(DownloadStatus::Downloading, 300, 75),
        ];
        assert_eq!(bar(&list), ("normal", Some(25)));
        assert_eq!(QueueSummary::of(&list).tooltip(), "Apex · загружается: 2");
    }

    #[test]
    fn queued_work_counts_in_the_tooltip_but_not_the_bar() {
        let list = [
            dl(DownloadStatus::Downloading, 100, 50),
            dl(DownloadStatus::Queued, 900, 0),
        ];
        assert_eq!(bar(&list), ("normal", Some(50)));
        assert_eq!(
            QueueSummary::of(&list).tooltip(),
            "Apex · загружается: 1, в очереди: 1"
        );
    }

    #[test]
    fn unknown_size_is_left_out_of_the_ratio() {
        let list = [
            dl(DownloadStatus::Downloading, 0, 4096),
            dl(DownloadStatus::Downloading, 100, 40),
        ];
        assert_eq!(bar(&list), ("normal", Some(40)));
    }

    fn is_link(t: &str) -> bool {
        t.trim().starts_with("https://")
    }

    #[test]
    fn clipboard_link_present_at_launch_is_not_offered() {
        let mut w = ClipboardWatch::new(Some("https://x.test/a.iso".into()));
        assert_eq!(w.observe(Some("https://x.test/a.iso".into()), is_link), None);
    }

    #[test]
    fn clipboard_failed_read_does_not_re_offer_the_same_link() {
        let mut w = ClipboardWatch::new(None);
        assert_eq!(w.observe(Some("https://x.test/a.iso".into()), is_link), Some("https://x.test/a.iso".into()));
        // Browser closing: the clipboard is briefly unreadable...
        assert_eq!(w.observe(None, is_link), None);
        // ...then readable again with the same link: no second popup.
        assert_eq!(w.observe(Some("https://x.test/a.iso".into()), is_link), None);
    }

    #[test]
    fn clipboard_offers_each_link_once_per_session() {
        let mut w = ClipboardWatch::new(None);
        assert!(w.observe(Some("https://x.test/a.iso".into()), is_link).is_some());
        assert_eq!(w.observe(Some("some text".into()), is_link), None);
        // Copied again later (or synced back from another device): not re-offered.
        assert_eq!(w.observe(Some("https://x.test/a.iso".into()), is_link), None);
        // A genuinely new link still is, trimmed.
        assert_eq!(w.observe(Some("  https://x.test/b.zip \n".into()), is_link), Some("https://x.test/b.zip".into()));
    }

    #[test]
    fn running_without_any_known_size_is_indeterminate() {
        let list = [dl(DownloadStatus::Downloading, 0, 4096)];
        assert_eq!(bar(&list), ("indeterminate", None));
    }

    #[test]
    fn all_paused_turns_the_bar_amber_and_keeps_the_position() {
        let list = [dl(DownloadStatus::Paused, 100, 40)];
        assert_eq!(bar(&list), ("paused", Some(40)));
        // Nothing is running, so the tooltip stays neutral.
        assert_eq!(QueueSummary::of(&list).tooltip(), "Apex Download Manager");
    }

    #[test]
    fn one_runner_beats_paused_neighbours() {
        let list = [
            dl(DownloadStatus::Paused, 100, 90),
            dl(DownloadStatus::Downloading, 100, 10),
        ];
        assert_eq!(bar(&list), ("normal", Some(50)));
    }

    #[test]
    fn overshooting_bytes_cannot_exceed_a_hundred() {
        // A resumed download can briefly report more bytes than the probe
        // reported as the length; the bar must not run past the end.
        let list = [dl(DownloadStatus::Downloading, 100, 140)];
        assert_eq!(bar(&list), ("normal", Some(100)));
    }
}
