use crate::db::Db;
use crate::models::{
    file_type_from_name, now_millis, Download, DownloadStatus, Segment,
    Settings,
};
use reqwest::header;
use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tokio::io::{AsyncSeekExt, AsyncWrite, AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;

/// Sound for the "Download complete" toast. Apex ships no audio file: it asks
/// the system for its own notification sound, so it follows the user's
/// sound scheme, volume and Do Not Disturb. Windows: the default toast chime.
/// Linux: the freedesktop sound-theme name for a finished task (played by
/// desktops whose notification server supports sounds, e.g. KDE).
#[cfg(windows)]
const COMPLETE_SOUND: &str = "Default";
#[cfg(not(windows))]
const COMPLETE_SOUND: &str = "complete";

const MIN_SEGMENT_BYTES: u64 = 256 * 1024;
const WRITE_BUFFER_BYTES: usize = 256 * 1024;
// Split safety (#69): `try_split` places a split at least MIN_SEGMENT_BYTES
// past the donor's published progress, and buffered bytes lag that progress
// by less than WRITE_BUFFER_BYTES. A bigger buffer could let a split land
// behind bytes the donor already wrote, so refuse to build if they drift.
const _: () = assert!(WRITE_BUFFER_BYTES as u64 <= MIN_SEGMENT_BYTES);
/// Buffered bytes are only counted as progress once they reach the file, and
/// the UI ticks every 500 ms. Flushing on that same beat keeps progress moving
/// on slow connections where a full buffer could take minutes to fill.
const FLUSH_INTERVAL: Duration = Duration::from_millis(500);
const TEMP_SUFFIX: &str = ".adm";
/// Windows caps a path component at 255 chars; stay well under so the
/// save dir + name + ".adm" suffix still fit (tokenized CDN URLs can put
/// 1000+ chars in the last path segment).
const MAX_NAME_CHARS: usize = 150;
pub(crate) const EVENT_CHANGED: &str = "download:changed";
const EVENT_REMOVED: &str = "download:removed";

struct ActiveHandle {
    cancel: CancellationToken,
    removing: Arc<AtomicBool>,
    pausing: Arc<AtomicBool>,
    join: Option<tauri::async_runtime::JoinHandle<()>>,
}

/// A browser capture held for the user to approve before it downloads.
#[derive(Clone)]
struct PendingCapture {
    id: String,
    url: String,
    file_name: Option<String>,
    request_headers: Vec<(String, String)>,
    /// Display values shown in the approval window.
    name: String,
    folder: String,
    /// Unix millis when staged; stale entries are pruned (tokenized URLs
    /// expire long before a day passes anyway).
    staged_at: i64,
    /// From the post-stage probe; 0 until (unless) the server tells us.
    size_bytes: u64,
    /// Probe found the link refused (4xx) - shown as a hint in the prompt.
    warning: String,
}

/// The page that linked the file, from the browser-captured Referer -
/// shown in the approval window so the user can tell which site asked.
fn referrer_of(headers: &[(String, String)]) -> String {
    headers
        .iter()
        .find(|(k, _)| k == "referer")
        .map(|(_, v)| v.clone())
        .unwrap_or_default()
}

/// More prompts than this means something is auto-retrying, not a user
/// clicking links; further captures are rejected so the extension hands the
/// download back to the browser instead.
const MAX_PENDING_CAPTURES: usize = 25;
/// Progress window width and its gap from the screen edges (logical px).
const PROGRESS_W: f64 = 380.0;
const PROGRESS_MARGIN: f64 = 16.0;

const MAX_PENDING_AGE_MS: i64 = 24 * 60 * 60 * 1000;

/// Identity of a capture for dedup: pages that auto-retry a canceled
/// download mint a fresh URL each attempt (rotating token/correlationId
/// query params), so compare the URL without its query plus the file name.
fn capture_key(url: &str, name: &str) -> String {
    let base = url.split(['?', '#']).next().unwrap_or(url);
    format!("{}|{}", base, name.to_ascii_lowercase())
}

/// What a fresh capture matches among the downloads we already have.
pub enum DupStatus {
    New,
    /// Same file is queued/downloading/paused right now (name of the match).
    Active(String),
    /// Same file finished earlier and is still on disk.
    Done,
}

/// The subset of a pending capture the approval window renders.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CaptureView {
    id: String,
    url: String,
    name: String,
    folder: String,
    /// Page that linked the file ("" when unknown).
    referrer: String,
    /// 0 while unknown.
    size_bytes: u64,
    /// "" when there is nothing to warn about.
    warning: String,
}

pub struct DownloadManager {
    app: AppHandle,
    db: Arc<Mutex<Db>>,
    active: Arc<Mutex<HashMap<String, ActiveHandle>>>,
    settings: Arc<Mutex<Settings>>,
    limiter: Arc<RateLimiter>,
    /// Per-download limiters for running tasks, so a limit change applies to
    /// an in-flight download immediately.
    task_limiters: Arc<Mutex<HashMap<String, Arc<RateLimiter>>>>,
    /// Rebuilt when the proxy setting changes; running tasks keep the client
    /// they started with, new ones pick up the fresh one.
    client: Arc<Mutex<reqwest::Client>>,
    /// Ordered so the approval window shows captures in arrival order.
    pending_captures: Arc<Mutex<Vec<PendingCapture>>>,
    /// Downloads shown in the progress window, in the order they started.
    progress_tracked: Arc<Mutex<Vec<String>>>,
    /// The progress window was opened by minimizing the main window, so
    /// restoring it should close the progress window again.
    progress_from_minimize: Arc<AtomicBool>,
    /// Where Apex last pinned the progress window (logical px), and whether
    /// the user has since dragged it elsewhere; once moved it stays where
    /// they put it for the rest of the session.
    progress_placed: Arc<Mutex<Option<(f64, f64)>>>,
    progress_user_moved: Arc<AtomicBool>,
}

/// Default User-Agent when the browser didn't supply its own (manual adds).
/// A browser UA, not an honest product string: WAFs commonly 403 download-tool
/// UAs (verified against Cloudflare - "ApexDownloadManager/1.0" was refused
/// where this exact string passed). Captures override it with the real
/// browser's UA via request_headers.
const DEFAULT_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/// Build the shared HTTP client, optionally routed through a proxy
/// (http://, https:// or socks5://, with optional user:pass@).
///
/// rustls rather than the platform TLS: Cloudflare's bot scoring 403s the
/// schannel ClientHello outright (same request, same headers passes with
/// rustls). Native roots keep corporate/AV MITM proxies working; the bundled
/// Mozilla roots (webpki-roots) cover public roots Windows has not fetched
/// yet - its store fills lazily, only when schannel first needs a root, so a
/// site on a newer root (aimp.ru, GlobalSign R46) failed until the browser
/// happened to pull it in.
pub(crate) fn build_client(proxy_url: &str) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .user_agent(DEFAULT_UA)
        .use_rustls_tls()
        .connect_timeout(Duration::from_secs(30));
    let proxy_url = proxy_url.trim();
    if !proxy_url.is_empty() {
        let proxy = reqwest::Proxy::all(proxy_url)
            .map_err(|e| format!("invalid proxy \"{proxy_url}\": {e}"))?;
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(|e| e.to_string())
}

impl DownloadManager {
    pub fn new(app: AppHandle) -> Result<Self, String> {
        let data_dir = crate::data_dir(&app)?;
        crate::diag::init(&data_dir);
        let db = Db::open(&data_dir.join("apex.db"))?;
        let mut settings = db.load_settings();
        if settings.capture_token.is_empty() {
            settings.capture_token = uuid::Uuid::new_v4().simple().to_string();
            db.save_settings(&settings)?;
        }
        let limiter = Arc::new(RateLimiter::new(settings.speed_limit_kbps * 1024));
        // A saved-but-now-invalid proxy must not brick startup; fall back to
        // a direct connection (Settings still shows the configured value).
        let client = build_client(&settings.proxy_url).or_else(|_| build_client(""))?;
        Ok(DownloadManager {
            app,
            db: Arc::new(Mutex::new(db)),
            active: Arc::new(Mutex::new(HashMap::new())),
            settings: Arc::new(Mutex::new(settings)),
            limiter,
            task_limiters: Arc::new(Mutex::new(HashMap::new())),
            client: Arc::new(Mutex::new(client)),
            pending_captures: Arc::new(Mutex::new(Vec::new())),
            progress_tracked: Arc::new(Mutex::new(Vec::new())),
            progress_from_minimize: Arc::new(AtomicBool::new(false)),
            progress_placed: Arc::new(Mutex::new(None)),
            progress_user_moved: Arc::new(AtomicBool::new(false)),
        })
    }

    pub(crate) fn clone_ref(&self) -> DownloadManager {
        DownloadManager {
            app: self.app.clone(),
            db: self.db.clone(),
            active: self.active.clone(),
            settings: self.settings.clone(),
            limiter: self.limiter.clone(),
            task_limiters: self.task_limiters.clone(),
            client: self.client.clone(),
            pending_captures: self.pending_captures.clone(),
            progress_tracked: self.progress_tracked.clone(),
            progress_from_minimize: self.progress_from_minimize.clone(),
            progress_placed: self.progress_placed.clone(),
            progress_user_moved: self.progress_user_moved.clone(),
        }
    }

    pub fn list(&self) -> Result<Vec<Download>, String> {
        self.db.lock().unwrap().list_downloads()
    }

    pub fn get(&self, id: &str) -> Result<Option<Download>, String> {
        self.db.lock().unwrap().get_download(id)
    }

    pub fn get_settings(&self) -> Settings {
        self.settings.lock().unwrap().clone()
    }

    pub fn update_settings(&self, s: Settings) -> Result<Settings, String> {
        let s = Settings {
            max_concurrent: s.max_concurrent.clamp(1, 10),
            segments_per_download: s.segments_per_download.clamp(1, 32),
            proxy_url: s.proxy_url.trim().to_string(),
            offpeak_start_min: s.offpeak_start_min.min(24 * 60 - 1),
            offpeak_end_min: s.offpeak_end_min.min(24 * 60 - 1),
            ..s
        };
        // Validate + rebuild the client before persisting, so a bad proxy URL
        // is rejected at save time instead of failing every download.
        if s.proxy_url != self.settings.lock().unwrap().proxy_url {
            *self.client.lock().unwrap() = build_client(&s.proxy_url)?;
        }
        self.db.lock().unwrap().save_settings(&s)?;
        *self.settings.lock().unwrap() = s.clone();
        self.apply_scheduler_limit();
        // A raised concurrency limit may allow queued items to start.
        self.promote_queued();
        Ok(s)
    }

    pub fn get_ui_value(&self, key: &str) -> Option<String> {
        self.db.lock().unwrap().get_ui_value(key)
    }

    pub fn set_ui_value(&self, key: &str, value: Option<&str>) -> Result<(), String> {
        self.db.lock().unwrap().set_ui_value(key, value)
    }

    /// Point the global limiter at whatever cap should be in force right now
    /// (scheduler-aware). Called on settings changes and by the periodic tick
    /// so window boundaries take effect without any user action.
    pub fn apply_scheduler_limit(&self) {
        use chrono::Timelike;
        let now = chrono::Local::now();
        let now_min = now.hour() * 60 + now.minute();
        let kbps = self
            .settings
            .lock()
            .unwrap()
            .effective_speed_limit_kbps(now_min);
        self.limiter.set_limit(kbps * 1024);
    }

    pub fn add(
        &self,
        url: String,
        save_dir: Option<String>,
        file_name: Option<String>,
        request_headers: Vec<(String, String)>,
    ) -> Result<Download, String> {
        let url = url.trim().to_string();
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("Only http(s) URLs are supported".into());
        }
        let mut request_headers = request_headers;
        ensure_referer(&url, &mut request_headers);
        let settings = self.get_settings();
        let explicit_dir = save_dir.filter(|d| !d.trim().is_empty());
        let name = file_name
            .filter(|n| !n.trim().is_empty())
            .map(|n| sanitize_filename(&n))
            .unwrap_or_else(|| filename_from_url(&url));
        let dir = match explicit_dir {
            Some(d) => d,
            None => settings.folder_for_file(&name),
        };
        let now = now_millis();
        let d = Download {
            id: uuid::Uuid::new_v4().to_string(),
            file_type: file_type_from_name(&name),
            name,
            url,
            size_bytes: 0,
            downloaded_bytes: 0,
            progress: 0.0,
            speed_bytes_per_sec: 0,
            eta_seconds: 0,
            status: DownloadStatus::Queued,
            segments: 1,
            modified_at: now,
            save_path: dir,
            supports_ranges: false,
            error: None,
            created_at: now,
            start_at: None,
            kind: crate::models::default_kind(),
            speed_limit_kbps: 0,
            video_format: None,
            subtitle_lang: None,
            etag: None,
            last_modified: None,
            segment_states: Vec::new(),
            request_headers,
            // Unordered until the user moves it: new arrivals fall in behind
            // whatever is already waiting, by creation time.
            queue_order: None,
        };
        self.db.lock().unwrap().upsert_download(&d)?;
        self.emit_changed(&d);
        self.try_start(&d.id)?;
        self.db
            .lock()
            .unwrap()
            .get_download(&d.id)?
            .ok_or_else(|| "download vanished".to_string())
    }

    /// Queue a video for yt-dlp. `title`/`ext` name the file; `selector` is the
    /// -f format string picked in the quality dialog.
    pub fn add_video(
        &self,
        url: String,
        title: String,
        ext: String,
        selector: String,
        save_dir: Option<String>,
        subtitle_lang: Option<String>,
        request_headers: Vec<(String, String)>,
    ) -> Result<Download, String> {
        let url = url.trim().to_string();
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("Only http(s) URLs are supported".into());
        }
        let settings = self.get_settings();
        let ext = ext.trim().trim_matches('.').to_string();
        let title = if title.trim().is_empty() { "video".to_string() } else { title };
        let name = sanitize_filename(&format!("{}.{}", title.trim(), ext));
        let dir = match save_dir.filter(|d| !d.trim().is_empty()) {
            Some(d) => d,
            None => settings.folder_for_file(&name),
        };
        let now = now_millis();
        let d = Download {
            id: uuid::Uuid::new_v4().to_string(),
            file_type: file_type_from_name(&name),
            name,
            url,
            size_bytes: 0,
            downloaded_bytes: 0,
            progress: 0.0,
            speed_bytes_per_sec: 0,
            eta_seconds: 0,
            status: DownloadStatus::Queued,
            segments: 1,
            modified_at: now,
            save_path: dir,
            supports_ranges: false,
            error: None,
            created_at: now,
            start_at: None,
            kind: "video".into(),
            speed_limit_kbps: 0,
            video_format: Some(selector),
            subtitle_lang: subtitle_lang.filter(|l| !l.trim().is_empty()),
            etag: None,
            last_modified: None,
            segment_states: Vec::new(),
            request_headers,
            queue_order: None,
        };
        self.db.lock().unwrap().upsert_download(&d)?;
        self.emit_changed(&d);
        self.try_start(&d.id)?;
        self.db
            .lock()
            .unwrap()
            .get_download(&d.id)?
            .ok_or_else(|| "download vanished".to_string())
    }

    /// Compare a capture against existing downloads, using the same
    /// url-minus-query + name identity as pending dedup so repeat clicks
    /// carrying fresh tokenized URLs still line up with the original.
    pub fn duplicate_status(&self, url: &str, file_name: Option<&str>) -> DupStatus {
        let name = file_name
            .filter(|n| !n.trim().is_empty())
            .map(sanitize_filename)
            .unwrap_or_else(|| filename_from_url(url));
        let key = capture_key(url, &name);
        let Ok(downloads) = self.db.lock().unwrap().list_downloads() else {
            return DupStatus::New;
        };
        for d in downloads {
            if d.url != url && capture_key(&d.url, &d.name) != key {
                continue;
            }
            match d.status {
                DownloadStatus::Downloading
                | DownloadStatus::Pausing
                | DownloadStatus::Queued
                | DownloadStatus::Merging
                | DownloadStatus::Paused => return DupStatus::Active(d.name),
                DownloadStatus::Completed => {
                    // Deleted from disk since then → nothing to warn about.
                    if Path::new(&d.save_path).join(&d.name).exists() {
                        return DupStatus::Done;
                    }
                }
                DownloadStatus::Failed => {}
            }
        }
        DupStatus::New
    }

    /// Hold a browser capture for user approval instead of downloading it
    /// immediately. Emits `capture:pending` and brings the window forward so
    /// the prompt is seen even when Apex sits in the tray. Nothing is written
    /// to the downloads list until the user approves.
    pub fn stage_capture(
        &self,
        url: String,
        file_name: Option<String>,
        request_headers: Vec<(String, String)>,
    ) -> Result<String, String> {
        let url = url.trim().to_string();
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("Only http(s) URLs are supported".into());
        }
        let mut request_headers = request_headers;
        ensure_referer(&url, &mut request_headers);
        let settings = self.get_settings();
        let preview_name = file_name
            .clone()
            .filter(|n| !n.trim().is_empty())
            .map(|n| sanitize_filename(&n))
            .unwrap_or_else(|| filename_from_url(&url));
        let folder = settings.folder_for_file(&preview_name);
        // A repeat of something already downloaded gets flagged in the prompt,
        // so approving is a conscious "yes, again" (the new copy is renamed
        // alongside the old one, never overwriting it).
        let warning = match self.duplicate_status(&url, Some(&preview_name)) {
            DupStatus::Done => {
                "Этот файл уже скачан. При загрузке будет сохранена новая копия.".to_string()
            }
            _ => String::new(),
        };
        let id = uuid::Uuid::new_v4().to_string();
        {
            let mut list = self.pending_captures.lock().unwrap();
            let now = now_millis();
            list.retain(|p| now - p.staged_at < MAX_PENDING_AGE_MS);

            // Retry of something already awaiting approval? Refresh the held
            // entry (the newest URL carries the freshest access token) and
            // re-raise the window instead of stacking another prompt.
            let key = capture_key(&url, &preview_name);
            if let Some(existing) = list
                .iter_mut()
                .find(|p| capture_key(&p.url, &p.name) == key)
            {
                existing.url = url;
                if file_name.is_some() {
                    existing.file_name = file_name;
                }
                existing.request_headers = request_headers;
                existing.staged_at = now;
                let id = existing.id.clone();
                drop(list);
                self.ensure_capture_window();
                return Ok(id);
            }

            if list.len() >= MAX_PENDING_CAPTURES {
                return Err(
                    "too many downloads awaiting approval; approve or block them in Apex first"
                        .into(),
                );
            }
            list.push(PendingCapture {
                id: id.clone(),
                url: url.clone(),
                file_name,
                request_headers: request_headers.clone(),
                name: preview_name.clone(),
                folder: folder.clone(),
                staged_at: now,
                size_bytes: 0,
                warning: warning.clone(),
            });
        }
        // Pop up a small always-on-top approval window (IDM-style), separate
        // from the main app. Created hidden; it shows itself once its React
        // side has loaded the pending list. Subsequent captures reuse it.
        self.ensure_capture_window();
        let _ = self.app.emit(
            "capture:pending",
            CaptureView {
                id: id.clone(),
                url,
                name: preview_name,
                folder,
                referrer: referrer_of(&request_headers),
                size_bytes: 0,
                warning,
            },
        );
        // Probe in the background for the server's real file name and size -
        // onCreated fires before the browser resolves the filename, and
        // tokenized URLs name the file uselessly. The prompt should show
        // what the user is actually approving.
        let mgr = self.clone_ref();
        let probe_id = id.clone();
        tauri::async_runtime::spawn(async move {
            mgr.refine_capture(&probe_id).await;
        });
        Ok(id)
    }

    /// Fill in a staged capture's size and (when the URL name is garbage)
    /// its Content-Disposition file name via a 1-byte probe, then tell the
    /// approval window. Best-effort: any failure just leaves the preview.
    async fn refine_capture(&self, id: &str) {
        let (url, headers) = {
            let list = self.pending_captures.lock().unwrap();
            match list.iter().find(|p| p.id == id) {
                Some(p) => (p.url.clone(), p.request_headers.clone()),
                None => return,
            }
        };
        let client = self.client.lock().unwrap().clone();
        let probe = match tokio::time::timeout(
            Duration::from_secs(15),
            probe_url(&client, &url, &headers),
        )
        .await
        {
            Ok(Ok(p)) => p,
            // A 4xx means the link itself is bad (tokenized URLs expire fast)
            // - worth telling the user before they approve into a failure.
            // Network errors and timeouts stay silent; the engine retries
            // those on its own after approval.
            Ok(Err(e)) if e.contains("server returned 4") => {
                let view = {
                    let mut list = self.pending_captures.lock().unwrap();
                    let Some(p) = list.iter_mut().find(|p| p.id == id) else {
                        return;
                    };
                    p.warning = format!(
                        "{e} (the link may have expired; try downloading again from the page)"
                    );
                    CaptureView {
                        id: p.id.clone(),
                        url: p.url.clone(),
                        name: p.name.clone(),
                        folder: p.folder.clone(),
                        referrer: referrer_of(&p.request_headers),
                        size_bytes: p.size_bytes,
                        warning: p.warning.clone(),
                    }
                };
                let _ = self.app.emit("capture:updated", view);
                return;
            }
            _ => return,
        };
        let settings = self.get_settings();
        let view = {
            let mut list = self.pending_captures.lock().unwrap();
            let Some(p) = list.iter_mut().find(|p| p.id == id) else {
                return; // resolved while we probed
            };
            p.size_bytes = probe.size;
            // Adopt the server's name by the same rule the engine applies on
            // download start, so the prompt previews the final outcome.
            if let Some(server_name) = probe.file_name {
                if p.file_name.is_none()
                    && (p.name == "download" || Path::new(&p.name).extension().is_none())
                {
                    p.name = sanitize_filename(&server_name);
                    p.file_name = Some(p.name.clone());
                    if settings.auto_organize {
                        p.folder = settings.folder_for_file(&p.name);
                    }
                }
            }
            CaptureView {
                id: p.id.clone(),
                url: p.url.clone(),
                name: p.name.clone(),
                folder: p.folder.clone(),
                referrer: referrer_of(&p.request_headers),
                size_bytes: p.size_bytes,
                // Keep any duplicate-download note the staging attached.
                warning: p.warning.clone(),
            }
        };
        let _ = self.app.emit("capture:updated", view);
    }

    fn ensure_capture_window(&self) {
        // Existing (hidden after a previous round): just raise it. Showing from
        // Rust is reliable here; a JS show() during the webview's initial load
        // does not stick, so visibility is driven from this side.
        if let Some(win) = self.app.get_webview_window("capture") {
            let _ = win.show();
            let _ = win.set_focus();
            return;
        }
        let app = self.app.clone();
        // Window creation must happen on the main thread on Windows. Built
        // visible (the reliable native path) - React fills it in immediately.
        let _ = app.clone().run_on_main_thread(move || {
            if let Ok(win) = tauri::WebviewWindowBuilder::new(
                &app,
                "capture",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("Apex — подтверждение загрузки")
            .inner_size(440.0, 516.0)
            .resizable(false)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .center()
            .build()
            {
                let _ = win.show();
                let _ = win.set_focus();
            }
        });
    }

    /// Show a browser capture that has started downloading in the progress
    /// window (when the setting is on). The window picks rows up from
    /// `progress:track` and keeps them current from `download:changed`.
    pub fn track_progress(&self, d: &Download) {
        if !self.get_settings().show_progress_window {
            return;
        }
        {
            let mut list = self.progress_tracked.lock().unwrap();
            self.progress_from_minimize.store(false, Ordering::SeqCst);
            if !list.contains(&d.id) {
                list.push(d.id.clone());
            }
        }
        self.ensure_progress_window();
        let _ = self.app.emit("progress:track", d.id.clone());
    }

    /// The main window was minimized: show every running download in the
    /// progress window, so they can still be watched. Nothing running,
    /// nothing shown. This has its own setting, separate from captures.
    pub fn show_progress_for_active(&self) {
        if !self.get_settings().show_progress_on_minimize {
            return;
        }
        let Ok(all) = self.list() else { return };
        let ids: Vec<String> = all
            .iter()
            .filter(|d| matches!(
                d.status,
                DownloadStatus::Downloading
                    | DownloadStatus::Pausing
                    | DownloadStatus::Merging
                    | DownloadStatus::Queued
            ))
            .map(|d| d.id.clone())
            .collect();
        if ids.is_empty() {
            return;
        }
        {
            let mut list = self.progress_tracked.lock().unwrap();
            if list.is_empty() {
                self.progress_from_minimize.store(true, Ordering::SeqCst);
            }
            for id in &ids {
                if !list.contains(id) {
                    list.push(id.clone());
                }
            }
        }
        self.ensure_progress_window();
        for id in ids {
            let _ = self.app.emit("progress:track", id);
        }
    }

    /// The main window is back: close the progress window if minimizing is
    /// what opened it (one opened by a capture stays).
    pub fn hide_progress_after_restore(&self) {
        if self.progress_from_minimize.swap(false, Ordering::SeqCst) {
            self.dismiss_progress();
        }
    }

    /// Ids in the progress window, oldest first, for a window that mounts
    /// after the events it would have caught.
    pub fn list_progress_tracked(&self) -> Vec<String> {
        self.progress_tracked.lock().unwrap().clone()
    }

    /// The window was closed (by the user or after everything finished):
    /// forget its rows so the next capture starts a fresh list.
    pub fn dismiss_progress(&self) {
        self.progress_from_minimize.store(false, Ordering::SeqCst);
        self.progress_tracked.lock().unwrap().clear();
        if let Some(win) = self.app.get_webview_window("progress") {
            let _ = win.hide();
        }
    }

    /// Fit the progress window to its content. Until the user moves it, its
    /// bottom-right corner stays pinned above the taskbar so it grows upward;
    /// after a move it keeps the user's spot, nudged only to stay on screen.
    pub fn fit_progress_window(&self, height: f64) {
        let Some(win) = self.app.get_webview_window("progress") else {
            return;
        };
        // NaN would pass through clamp() and reach the OS window.
        if !height.is_finite() {
            return;
        }
        let h = height.clamp(80.0, 560.0);
        let _ = win.set_size(tauri::LogicalSize::new(PROGRESS_W, h));
        let Ok(Some(mon)) = win.current_monitor() else {
            return;
        };
        let scale = mon.scale_factor();
        let area = mon.work_area();
        let left = area.position.x as f64 / scale;
        let top = area.position.y as f64 / scale;
        let right = left + area.size.width as f64 / scale;
        let bottom = top + area.size.height as f64 / scale;

        // Not where we last put it: the user dragged it.
        let mut placed = self.progress_placed.lock().unwrap();
        if let (Some((px, py)), Ok(cur)) = (*placed, win.outer_position()) {
            let (cx, cy) = (cur.x as f64 / scale, cur.y as f64 / scale);
            if (cx - px).abs() > 2.0 || (cy - py).abs() > 2.0 {
                self.progress_user_moved.store(true, Ordering::SeqCst);
            }
        }

        if self.progress_user_moved.load(Ordering::SeqCst) {
            // Keep the user's spot; only pull it back if growing would push
            // it off the work area.
            if let Ok(cur) = win.outer_position() {
                let x = (cur.x as f64 / scale).clamp(left, (right - PROGRESS_W).max(left));
                let y = (cur.y as f64 / scale).clamp(top, (bottom - h).max(top));
                let _ = win.set_position(tauri::LogicalPosition::new(x, y));
            }
            return;
        }
        let x = right - PROGRESS_W - PROGRESS_MARGIN;
        let y = bottom - h - PROGRESS_MARGIN;
        let _ = win.set_position(tauri::LogicalPosition::new(x, y));
        *placed = Some((x, y));
    }

    fn ensure_progress_window(&self) {
        // Shown without focus: the user just approved a download and is
        // probably back in the browser, so this must not steal the keyboard.
        if let Some(win) = self.app.get_webview_window("progress") {
            let _ = win.show();
            return;
        }
        let app = self.app.clone();
        let _ = app.clone().run_on_main_thread(move || {
            const W: f64 = PROGRESS_W;
            const H: f64 = 160.0;
            const MARGIN: f64 = PROGRESS_MARGIN;
            let mut builder = tauri::WebviewWindowBuilder::new(
                &app,
                "progress",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("Apex — ход загрузки")
            .inner_size(W, H)
            .resizable(false)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            // The card colour from the first frame: without it the webview
            // shows white until React paints, a flash in the corner.
            .background_color(tauri::window::Color(15, 19, 26, 255));
            // Bottom-right of the primary monitor's work area, clear of the
            // taskbar, like a notification.
            if let Ok(Some(mon)) = app.primary_monitor() {
                let scale = mon.scale_factor();
                let area = mon.work_area();
                let x = (area.position.x as f64 + area.size.width as f64) / scale - W - MARGIN;
                let y = (area.position.y as f64 + area.size.height as f64) / scale - H - MARGIN;
                builder = builder.position(x, y);
            }
            if let Ok(win) = builder.build() {
                let _ = win.show();
            }
        });
    }

    /// Captures currently waiting for approval, in arrival order.
    pub fn list_pending_captures(&self) -> Vec<CaptureView> {
        let mut list = self.pending_captures.lock().unwrap();
        let now = now_millis();
        list.retain(|p| now - p.staged_at < MAX_PENDING_AGE_MS);
        list.iter()
            .map(|p| CaptureView {
                id: p.id.clone(),
                url: p.url.clone(),
                name: p.name.clone(),
                folder: p.folder.clone(),
                referrer: referrer_of(&p.request_headers),
                size_bytes: p.size_bytes,
                warning: p.warning.clone(),
            })
            .collect()
    }

    /// Approve or reject a staged capture. On approval it becomes a normal
    /// download (with the browser's headers); rejection drops it entirely.
    /// An unknown id (already resolved) is a no-op.
    pub fn resolve_capture(
        &self,
        id: &str,
        approved: bool,
        save_dir: Option<String>,
        file_name: Option<String>,
    ) -> Result<Option<Download>, String> {
        let pending = {
            let mut list = self.pending_captures.lock().unwrap();
            match list.iter().position(|p| p.id == id) {
                Some(i) => list.remove(i),
                None => return Ok(None),
            }
        };
        if !approved {
            return Ok(None);
        }
        let name = file_name
            .filter(|n| !n.trim().is_empty())
            .or(pending.file_name);
        let d = self.add(pending.url, save_dir, name, pending.request_headers)?;
        self.track_progress(&d);
        Ok(Some(d))
    }

    /// Cap one download's speed (KB/s, 0 = uncapped). Takes effect
    /// immediately when the download is running; yt-dlp downloads pick the
    /// new limit up on their next start.
    pub fn set_speed_limit(&self, id: &str, kbps: u64) -> Result<(), String> {
        let mut d = self
            .db
            .lock()
            .unwrap()
            .get_download(id)?
            .ok_or("download not found")?;
        d.speed_limit_kbps = kbps;
        d.modified_at = now_millis();
        self.db.lock().unwrap().upsert_download(&d)?;
        if let Some(l) = self.task_limiters.lock().unwrap().get(id) {
            l.set_limit(kbps * 1024);
        }
        self.emit_changed(&d);
        Ok(())
    }

    pub fn pause(&self, id: &str) -> Result<(), String> {
        let handle = {
            let map = self.active.lock().unwrap();
            map.get(id).map(|h| (h.cancel.clone(), h.pausing.clone()))
        };
        if let Some((token, pausing)) = handle {
            // Show "Pausing" until the connections have actually stopped
            // (idea from iiAhmedYT, #53); the task itself writes Paused.
            pausing.store(true, Ordering::SeqCst);
            token.cancel();
            if let Ok(Some(mut d)) = self.db.lock().unwrap().get_download(id) {
                d.status = DownloadStatus::Pausing;
                d.speed_bytes_per_sec = 0;
                self.emit_changed(&d);
            }
            return Ok(());
        }
        // Not running (e.g. queued): flip it to paused directly.
        let mut d = self
            .db
            .lock()
            .unwrap()
            .get_download(id)?
            .ok_or("download not found")?;
        if matches!(d.status, DownloadStatus::Queued | DownloadStatus::Downloading) {
            d.status = DownloadStatus::Paused;
            d.modified_at = now_millis();
            self.db.lock().unwrap().upsert_download(&d)?;
            self.emit_changed(&d);
        }
        Ok(())
    }

    /// Point a download at a fresh URL and carry on from the bytes already on
    /// disk. Signed CDN links expire while something sits paused or queued;
    /// without this the only way forward is to start the whole file again.
    ///
    /// The existing resume validation still has the last word: if the server
    /// behind the new address disagrees about the file (ETag/If-Range), the
    /// transfer restarts from zero exactly as it would have anyway.
    pub fn set_url(&self, id: &str, url: &str) -> Result<(), String> {
        let url = url.trim().to_string();
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("Only http(s) URLs are supported".into());
        }
        if self.active.lock().unwrap().contains_key(id) {
            return Err("Pause the download before changing its address".into());
        }
        let mut d = self
            .db
            .lock()
            .unwrap()
            .get_download(id)?
            .ok_or("download not found")?;
        if d.status == DownloadStatus::Completed {
            return Err("That download has already finished".into());
        }
        if d.url == url {
            return Ok(());
        }

        d.request_headers = carry_headers(&d.url, &url, std::mem::take(&mut d.request_headers));
        ensure_referer(&url, &mut d.request_headers);
        d.url = url;
        d.error = None;
        d.modified_at = now_millis();
        self.db.lock().unwrap().upsert_download(&d)?;
        self.emit_changed(&d);
        // The point of a fresh address is to keep going, so pick it back up -
        // try_start queues it instead if every slot is busy.
        self.resume(id)
    }

    pub fn resume(&self, id: &str) -> Result<(), String> {
        let d = self
            .db
            .lock()
            .unwrap()
            .get_download(id)?
            .ok_or("download not found")?;
        match d.status {
            DownloadStatus::Completed
            | DownloadStatus::Downloading
            | DownloadStatus::Pausing
            | DownloadStatus::Merging => Ok(()),
            _ => self.try_start(id),
        }
    }

    /// Schedule a download to start at `start_at` (unix millis), or clear the
    /// schedule (None = start as soon as a slot frees up).
    pub async fn schedule(&self, id: &str, start_at: Option<i64>) -> Result<(), String> {
        self.stop_and_join(id, false).await;
        let mut d = self
            .db
            .lock()
            .unwrap()
            .get_download(id)?
            .ok_or("download not found")?;
        if d.status == DownloadStatus::Completed {
            return Err("download already completed".into());
        }
        d.start_at = start_at;
        d.status = DownloadStatus::Queued;
        d.modified_at = now_millis();
        self.db.lock().unwrap().upsert_download(&d)?;
        self.emit_changed(&d);
        if start_at.map_or(true, |t| t <= now_millis()) {
            self.try_start(id)?;
        }
        Ok(())
    }

    pub async fn restart(&self, id: &str) -> Result<(), String> {
        self.stop_and_join(id, false).await;
        let mut d = self
            .db
            .lock()
            .unwrap()
            .get_download(id)?
            .ok_or("download not found")?;
        crate::diag::log(&format!(
            "reset host={} reason=user-restart lost_bytes={}",
            host_of(&d.url).unwrap_or_default(),
            d.downloaded_bytes
        ));
        if d.kind == "video" {
            crate::ytdlp::remove_partials(&d);
        } else {
            let _ = std::fs::remove_file(temp_path(&d));
        }
        d.segment_states.clear();
        d.downloaded_bytes = 0;
        d.progress = 0.0;
        d.size_bytes = 0;
        d.error = None;
        d.etag = None;
        d.last_modified = None;
        d.status = DownloadStatus::Queued;
        d.modified_at = now_millis();
        self.db.lock().unwrap().upsert_download(&d)?;
        self.emit_changed(&d);
        self.try_start(id)
    }

    pub async fn remove(&self, id: &str, delete_file: bool) -> Result<(), String> {
        self.stop_and_join(id, true).await;
        let d = self.db.lock().unwrap().get_download(id)?;
        if let Some(d) = d {
            // A half-finished temp file is useless without its record.
            if d.kind == "video" {
                crate::ytdlp::remove_partials(&d);
            } else {
                let _ = std::fs::remove_file(temp_path(&d));
            }
            // Only a finished download owns its final path. Before that, a
            // same-named file there is the user's own (names are deduped at
            // finalize), so deleting it would destroy an unrelated file.
            if delete_file && d.status == DownloadStatus::Completed {
                let _ = std::fs::remove_file(final_path(&d));
            }
            self.db.lock().unwrap().remove_download(id)?;
        }
        let _ = self.app.emit(EVENT_REMOVED, id.to_string());
        self.promote_queued();
        Ok(())
    }

    /// Completed downloads whose file is no longer there (#33), for a
    /// "File missing" marker. Only counted when the folder itself still
    /// exists: an unplugged USB drive or offline network share makes the
    /// file *unreachable*, not gone, and those entries must not be offered
    /// for removal. Reads the filesystem only.
    pub fn missing_files(&self) -> Result<Vec<String>, String> {
        Ok(self
            .list()?
            .into_iter()
            .filter(|d| d.status == DownloadStatus::Completed && file_is_missing(d))
            .map(|d| d.id)
            .collect())
    }

    pub fn open_file(&self, id: &str) -> Result<(), String> {
        let d = self
            .db
            .lock()
            .unwrap()
            .get_download(id)?
            .ok_or("download not found")?;
        // Same reasoning as remove(): an unfinished download's final path may
        // be someone else's file.
        if d.status != DownloadStatus::Completed {
            return Err("This download has not finished yet".into());
        }
        tauri_plugin_opener::open_path(final_path(&d), None::<&str>).map_err(|e| e.to_string())
    }

    pub fn show_in_folder(&self, id: &str) -> Result<(), String> {
        let d = self
            .db
            .lock()
            .unwrap()
            .get_download(id)?
            .ok_or("download not found")?;
        let path = final_path(&d);
        let target = if path.exists() { path } else { temp_path(&d) };
        tauri_plugin_opener::reveal_item_in_dir(target).map_err(|e| e.to_string())
    }

    async fn stop_and_join(&self, id: &str, removing: bool) {
        let handle = self.active.lock().unwrap().remove(id);
        if let Some(mut h) = handle {
            if removing {
                h.removing.store(true, Ordering::SeqCst);
            }
            h.cancel.cancel();
            if let Some(join) = h.join.take() {
                // Wait so the file handle is released before callers touch the file.
                let _ = tokio::time::timeout(Duration::from_secs(10), join).await;
            }
        }
    }

    /// Start `id` if a slot is free, otherwise leave it queued.
    fn try_start(&self, id: &str) -> Result<(), String> {
        let max = self.get_settings().max_concurrent as usize;
        let mut d = self
            .db
            .lock()
            .unwrap()
            .get_download(id)?
            .ok_or("download not found")?;

        let mut active = self.active.lock().unwrap();
        if active.contains_key(id) {
            return Ok(());
        }
        if active.len() >= max {
            if d.status != DownloadStatus::Queued {
                d.status = DownloadStatus::Queued;
                d.modified_at = now_millis();
                self.db.lock().unwrap().upsert_download(&d)?;
                self.emit_changed(&d);
            }
            return Ok(());
        }

        let cancel = CancellationToken::new();
        let removing = Arc::new(AtomicBool::new(false));
        let pausing = Arc::new(AtomicBool::new(false));
        let task_limiter = Arc::new(RateLimiter::new(d.speed_limit_kbps * 1024));
        self.task_limiters
            .lock()
            .unwrap()
            .insert(id.to_string(), task_limiter.clone());
        let ctx = TaskCtx {
            app: self.app.clone(),
            db: self.db.clone(),
            settings: self.settings.clone(),
            limiter: self.limiter.clone(),
            task_limiter,
            client: self.client.lock().unwrap().clone(),
            cancel: cancel.clone(),
            removing: removing.clone(),
            pausing: pausing.clone(),
        };
        let mgr = self.clone_ref();

        d.status = DownloadStatus::Downloading;
        d.error = None;
        d.start_at = None;
        d.modified_at = now_millis();
        self.db.lock().unwrap().upsert_download(&d)?;
        self.emit_changed(&d);

        let join = tauri::async_runtime::spawn(async move {
            run_download(ctx, mgr, d).await;
        });
        active.insert(
            id.to_string(),
            ActiveHandle {
                cancel,
                removing,
                pausing,
                join: Some(join),
            },
        );
        Ok(())
    }

    /// Fill any free slots with the oldest queued downloads.
    /// Move a waiting download within the queue. `direction` is one of
    /// "top", "up", "down", "bottom".
    ///
    /// Only queued downloads take part: something already running has no
    /// position to change, and reordering finished or failed rows would mean
    /// nothing. If the move frees the front of the queue and a slot is
    /// available, the new head starts immediately.
    pub fn move_in_queue(&self, id: &str, direction: &str) -> Result<(), String> {
        let mut queue = self.db.lock().unwrap().queued_in_order()?;
        let from = queue
            .iter()
            .position(|d| d.id == id)
            .ok_or_else(|| "that download is not waiting in the queue".to_string())?;
        let to = queue_target(from, queue.len() - 1, direction)?;
        if to == from {
            return Ok(());
        }
        let moved = queue.remove(from);
        queue.insert(to, moved);

        let ids: Vec<String> = queue.iter().map(|d| d.id.clone()).collect();
        self.db.lock().unwrap().set_queue_order(&ids)?;
        // Every row between the two positions shifted, so re-emit the lot -
        // the UI numbers each queued row from what it holds.
        for (i, d) in queue.iter_mut().enumerate() {
            d.queue_order = Some(i as i64);
            self.emit_changed(d);
        }
        // A new head only helps if there is room to run it.
        self.promote_queued();
        Ok(())
    }

    pub fn promote_queued(&self) {
        loop {
            let max = self.get_settings().max_concurrent as usize;
            let count = self.active.lock().unwrap().len();
            if count >= max {
                return;
            }
            let next = match self.db.lock().unwrap().oldest_queued(now_millis()) {
                Ok(Some(d)) => d,
                _ => return,
            };
            if self.try_start(&next.id).is_err() {
                return;
            }
        }
    }

    fn emit_changed(&self, d: &Download) {
        let _ = self.app.emit(EVENT_CHANGED, d);
    }
}

pub(crate) struct TaskCtx {
    pub(crate) app: AppHandle,
    pub(crate) db: Arc<Mutex<Db>>,
    pub(crate) settings: Arc<Mutex<Settings>>,
    pub(crate) limiter: Arc<RateLimiter>,
    /// This download's own cap, on top of the global limiter.
    pub(crate) task_limiter: Arc<RateLimiter>,
    pub(crate) client: reqwest::Client,
    pub(crate) cancel: CancellationToken,
    pub(crate) removing: Arc<AtomicBool>,
    /// Set by pause(): progress reports say Pausing until the task stops.
    pub(crate) pausing: Arc<AtomicBool>,
}

/// Whole-download retry attempts after a failure (on top of the per-segment
/// retries inside drive_download). Delays grow 5s → 15s → 45s.
const MAX_RETRIES: u32 = 3;

/// Where a queued download lands for a given move. `last` is the index of the
/// final item, so a move that would run off either end simply stays put.
fn queue_target(from: usize, last: usize, direction: &str) -> Result<usize, String> {
    Ok(match direction {
        "top" => 0,
        "up" => from.saturating_sub(1),
        "down" => (from + 1).min(last),
        "bottom" => last,
        other => return Err(format!("unknown queue move: {other}")),
    })
}

/// Errors worth retrying: transient network/server trouble. Permanent
/// conditions (bad disk path, gone/private content, missing tools) fail fast.
fn is_retryable(e: &str) -> bool {
    let e = e.to_lowercase();
    const PERMANENT: [&str; 8] = [
        "cannot create",
        "cannot allocate",
        "cannot finalize",
        "only http",
        "not installed",
        "404",
        "video unavailable",
        "private video",
    ];
    !PERMANENT.iter().any(|p| e.contains(p))
}

async fn run_download(ctx: TaskCtx, mgr: DownloadManager, mut d: Download) {
    let mut attempt: u32 = 0;
    let outcome = loop {
        let r = if d.kind == "video" {
            crate::ytdlp::drive_video(&ctx, &mut d).await
        } else {
            drive_download(&ctx, &mut d).await
        };
        match &r {
            Err(e)
                if attempt < MAX_RETRIES
                    && is_retryable(e)
                    && !ctx.cancel.is_cancelled()
                    && !ctx.removing.load(Ordering::SeqCst) =>
            {
                attempt += 1;
                let delay = Duration::from_secs(5 * 3u64.pow(attempt - 1));
                crate::diag::log(&format!(
                    "retry host={} attempt={attempt}/{MAX_RETRIES} in={}s error={e}",
                    host_of(&d.url).unwrap_or_default(),
                    delay.as_secs()
                ));
                d.error = Some(format!(
                    "{e}; retrying in {}s ({attempt}/{MAX_RETRIES})",
                    delay.as_secs()
                ));
                d.speed_bytes_per_sec = 0;
                d.eta_seconds = 0;
                d.modified_at = now_millis();
                let _ = ctx.db.lock().unwrap().upsert_download(&d);
                let _ = ctx.app.emit(EVENT_CHANGED, &d);
                tokio::select! {
                    _ = ctx.cancel.cancelled() => break Ok(false),
                    _ = tokio::time::sleep(delay) => {}
                }
                d.error = None;
            }
            _ => break r,
        }
    };

    let removing = ctx.removing.load(Ordering::SeqCst);
    if !removing {
        match outcome {
            Ok(true) => {
                d.status = DownloadStatus::Completed;
                d.error = None;
                d.progress = 100.0;
                d.speed_bytes_per_sec = 0;
                d.eta_seconds = 0;
                // Session cookies were only needed for the transfer; don't let
                // them outlive the download in the on-disk database.
                d.request_headers
                    .retain(|(k, _)| !k.eq_ignore_ascii_case("cookie"));
                let (notify, sound) = {
                    let s = ctx.settings.lock().unwrap();
                    (s.notify_on_complete, s.sound_on_complete)
                };
                if notify {
                    let mut toast = ctx
                        .app
                        .notification()
                        .builder()
                        .title("Загрузка завершена")
                        .body(&d.name);
                    if sound {
                        toast = toast.sound(COMPLETE_SOUND);
                    }
                    let _ = toast.show();
                }
            }
            Ok(false) => {
                // Cancelled by the user - pause, keeping progress.
                d.status = DownloadStatus::Paused;
                d.speed_bytes_per_sec = 0;
                d.eta_seconds = 0;
            }
            Err(e) => {
                d.status = DownloadStatus::Failed;
                d.error = Some(e);
                d.speed_bytes_per_sec = 0;
                d.eta_seconds = 0;
            }
        }
        d.modified_at = now_millis();
        let _ = ctx.db.lock().unwrap().upsert_download(&d);
        let _ = ctx.app.emit(EVENT_CHANGED, &d);
        // Optional tidy-up (#33): drop the finished entry, never the file.
        if d.status == DownloadStatus::Completed && ctx.settings.lock().unwrap().remove_completed {
            if ctx.db.lock().unwrap().remove_download(&d.id).is_ok() {
                let _ = ctx.app.emit(EVENT_REMOVED, d.id.clone());
            }
        }
    }

    // Deregister (remove()/restart() may have already taken the entry).
    mgr.active.lock().unwrap().remove(&d.id);
    mgr.task_limiters.lock().unwrap().remove(&d.id);
    if !removing {
        mgr.promote_queued();

        // If this completion drained the queue, offer the configured
        // post-queue action (frontend shows a cancellable countdown).
        if d.status == DownloadStatus::Completed {
            let action = ctx.settings.lock().unwrap().queue_done_action.clone();
            if action != "none" {
                let busy = ctx
                    .db
                    .lock()
                    .unwrap()
                    .list_downloads()
                    .unwrap_or_default()
                    .iter()
                    .any(|x| {
                        matches!(
                            x.status,
                            DownloadStatus::Downloading
                                | DownloadStatus::Queued
                                | DownloadStatus::Merging
                        )
                    });
                if !busy {
                    let _ = ctx.app.emit("queue:empty", action);
                }
            }
        }
    }
}

/// What the resume check (`Range: bytes=0-0` + `If-Range`) told us.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum ResumeVerdict {
    /// 206 (or no usable answer): keep the progress.
    Unchanged,
    /// A 200 that still describes the same file: same total size, and the same
    /// ETag or Last-Modified. Some servers and CDNs ignore `If-Range` and send
    /// the whole body anyway; that alone is no reason to throw progress away.
    IgnoredIfRange,
    /// A 200 for a different file: start over.
    Changed,
}

fn resume_verdict(
    status: reqwest::StatusCode,
    body_len: Option<u64>,
    etag: Option<&str>,
    last_modified: Option<&str>,
    d: &Download,
) -> ResumeVerdict {
    if status != reqwest::StatusCode::OK {
        return ResumeVerdict::Unchanged;
    }
    // A 200 carries the whole file, so its length is the file size.
    let same_size = d.size_bytes > 0 && body_len == Some(d.size_bytes);
    let same_etag = matches!((etag, d.etag.as_deref()), (Some(a), Some(b)) if a == b);
    let same_date =
        matches!((last_modified, d.last_modified.as_deref()), (Some(a), Some(b)) if a == b);
    if same_size && (same_etag || same_date) {
        ResumeVerdict::IgnoredIfRange
    } else {
        ResumeVerdict::Changed
    }
}

/// A download that has to start over says so, instead of silently dropping
/// back to 0%.
fn notify_restart(ctx: &TaskCtx, name: &str, reason: &str) {
    let _ = ctx
        .app
        .notification()
        .builder()
        .title("Загрузка начата заново")
        .body(format!("{name}\nПричина: {reason}"))
        .show();
}

/// Returns Ok(true) on completion, Ok(false) when cancelled, Err on failure.
async fn drive_download(ctx: &TaskCtx, d: &mut Download) -> Result<bool, String> {
    let tmp = temp_path(d);

    let host = host_of(&d.url).unwrap_or_default();
    let mut trust_if_range = true;

    // If the temp file disappeared, saved segment progress is meaningless.
    if !d.segment_states.is_empty() && d.downloaded_bytes > 0 && !tmp.exists() {
        crate::diag::log(&format!(
            "reset host={host} reason=temp-file-missing lost_bytes={}",
            d.downloaded_bytes
        ));
        notify_restart(ctx, &d.name, "its partial file was missing (moved, deleted or quarantined)");
        d.segment_states.clear();
        d.downloaded_bytes = 0;
        d.progress = 0.0;
    }

    // Resuming? Verify the remote file hasn't changed since we started, or we
    // would splice fresh bytes into a stale file and corrupt it silently.
    let has_progress = d.segment_states.iter().any(|s| s.downloaded > 0);
    if has_progress {
        if let Some(validator) = d.etag.clone().or_else(|| d.last_modified.clone()) {
            let check = with_headers(ctx.client.get(&d.url), &d.request_headers)
                .header(header::RANGE, "bytes=0-0")
                .header(header::IF_RANGE, validator)
                .send()
                .await;
            let verdict = tokio::select! {
                _ = ctx.cancel.cancelled() => return Ok(false),
                r = async { check } => match r {
                    Ok(resp) => {
                        let h = resp.headers();
                        let text = |name: header::HeaderName| {
                            h.get(name).and_then(|v| v.to_str().ok()).map(str::to_owned)
                        };
                        let v = resume_verdict(
                            resp.status(),
                            resp.content_length(),
                            text(header::ETAG).as_deref(),
                            text(header::LAST_MODIFIED).as_deref(),
                            d,
                        );
                        crate::diag::log(&format!(
                            "resume-check host={host} status={} verdict={v:?}",
                            resp.status().as_u16()
                        ));
                        v
                    }
                    Err(e) => {
                        // Network hiccup: let the segments retry normally.
                        crate::diag::log(&format!("resume-check host={host} error={e}"));
                        ResumeVerdict::Unchanged
                    }
                },
            };
            if verdict == ResumeVerdict::IgnoredIfRange {
                // This server answers 200 whenever If-Range is sent, so the
                // connections must not send it either or every range request
                // would come back whole. The same-file check above already
                // did If-Range's job for this run.
                trust_if_range = false;
            }
            if verdict == ResumeVerdict::Changed {
                crate::diag::log(&format!(
                    "reset host={host} reason=file-changed lost_bytes={}",
                    d.downloaded_bytes
                ));
                notify_restart(ctx, &d.name, "the file on the server changed");
                d.segment_states.clear();
                d.downloaded_bytes = 0;
                d.progress = 0.0;
                d.size_bytes = 0;
                d.etag = None;
                d.last_modified = None;
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }

    // 1. Probe the server if we don't yet know size/range support.
    if d.segment_states.is_empty() {
        let probe = tokio::select! {
            _ = ctx.cancel.cancelled() => return Ok(false),
            p = probe_url(&ctx.client, &d.url, &d.request_headers) => p?,
        };
        d.size_bytes = probe.size;
        d.supports_ranges = probe.supports_ranges;
        d.etag = probe.etag;
        d.last_modified = probe.last_modified;
        if let Some(name) = probe.file_name {
            // Adopt the server's name unless we already have a real one -
            // tokenized CDN URLs (Google video links etc.) put hundreds of
            // random chars and no extension in the last path segment.
            if d.name.is_empty()
                || d.name == "download"
                || Path::new(&d.name).extension().is_none()
            {
                d.name = sanitize_filename(&name);
                d.file_type = file_type_from_name(&d.name);
            }
        }
        // Still extensionless? Borrow the extension from Content-Type so the
        // file opens with the right app and the UI shows a real type.
        if Path::new(&d.name).extension().is_none() {
            if let Some(ext) = probe.content_type.as_deref().and_then(ext_for_content_type) {
                d.name = format!("{}.{ext}", d.name);
                d.file_type = file_type_from_name(&d.name);
            }
        }
        d.segment_states = plan_segments(
            d.size_bytes,
            d.supports_ranges,
            ctx.settings.lock().unwrap().segments_per_download,
        );
        d.segments = d.segment_states.len() as u32;
        let _ = ctx.db.lock().unwrap().upsert_download(d);
        let _ = ctx.app.emit(EVENT_CHANGED, &*d);
    }

    // 2. Prepare the temp file.
    std::fs::create_dir_all(&d.save_path).map_err(|e| format!("cannot create folder: {e}"))?;
    let tmp = temp_path(d);
    {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .open(&tmp)
            .map_err(|e| format!("cannot create file: {e}"))?;
        if d.size_bytes > 0 {
            // Fail fast on a file that can't fit instead of dying mid-transfer
            // (or letting a bogus multi-terabyte Content-Length fill the disk).
            if let Ok(free) = fs2::free_space(&d.save_path) {
                if d.size_bytes > free {
                    return Err(format!(
                        "cannot allocate file: needs {:.1} GB but only {:.1} GB free",
                        d.size_bytes as f64 / 1e9,
                        free as f64 / 1e9
                    ));
                }
            }
            mark_sparse(&file);
            file.set_len(d.size_bytes)
                .map_err(|e| format!("cannot allocate file: {e}"))?;
        }
    }

    // 3. Build the live segment table and launch one connection per
    //    unfinished segment. The table can grow while the download runs:
    //    whenever a connection finishes its range, the largest remaining
    //    range is split and the freed connection takes the second half
    //    (dynamic re-splitting), so no connection idles through the tail.
    let table: SegTable = Arc::new(Mutex::new(
        d.segment_states
            .iter()
            .map(|s| {
                Arc::new(SegCell {
                    start: s.start,
                    end: AtomicU64::new(s.end),
                    downloaded: AtomicU64::new(s.downloaded),
                })
            })
            .collect(),
    ));
    let splittable = d.supports_ranges && d.size_bytes > 0;
    let wanted = ctx.settings.lock().unwrap().segments_per_download.clamp(1, 32) as usize;

    // A resumed download may have only a couple of unfinished segments left;
    // split until every allowed connection has work, so the tail gets the
    // same parallelism as a fresh start.
    if splittable {
        while unfinished_count(&table) < wanted {
            if try_split(&table).is_none() {
                break;
            }
        }
    }

    let fail_cancel = ctx.cancel.child_token();
    let supports_ranges = d.supports_ranges;
    let request_headers = Arc::new(d.request_headers.clone());
    let mut next_index: usize = 0;
    let mut set: tokio::task::JoinSet<Result<(), String>> = tokio::task::JoinSet::new();
    let spawn_worker = {
        let client = ctx.client.clone();
        let url = d.url.clone();
        let tmp = tmp.clone();
        let limiter = ctx.limiter.clone();
        let task_limiter = ctx.task_limiter.clone();
        let token = fail_cancel.clone();
        let if_range = if trust_if_range {
            d.etag.clone().or_else(|| d.last_modified.clone())
        } else {
            None
        };
        move |set: &mut tokio::task::JoinSet<Result<(), String>>,
              cell: Arc<SegCell>,
              index: usize| {
            let token = token.clone();
            let fut = download_segment(
                client.clone(),
                url.clone(),
                tmp.clone(),
                cell,
                index,
                limiter.clone(),
                task_limiter.clone(),
                token.clone(),
                supports_ranges,
                if_range.clone(),
                request_headers.clone(),
            );
            set.spawn(async move {
                let res = fut.await;
                if res.is_err() {
                    // Abort siblings; user-cancel is distinguished later.
                    token.cancel();
                }
                res
            });
        }
    };
    {
        let cells: Vec<Arc<SegCell>> = table.lock().unwrap().iter().cloned().collect();
        for cell in cells {
            let finished = supports_ranges
                && cell.start + cell.downloaded.load(Ordering::Relaxed)
                    > cell.end.load(Ordering::Relaxed);
            if finished {
                continue; // resumed segment already complete
            }
            spawn_worker(&mut set, cell, next_index);
            next_index += 1;
        }
    }

    // 4. Monitor progress until every connection settles. Each finished
    //    connection triggers a split of the largest remaining range, keeping
    //    all allowed connections busy until nothing is worth splitting.
    let mut ticker = tokio::time::interval(Duration::from_millis(500));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_bytes: u64 = d.downloaded_bytes;
    let mut last_time = Instant::now();
    let mut speed_ema: f64 = 0.0;
    let mut tick_n: u32 = 0;
    let mut first_err: Option<String> = None;

    loop {
        tokio::select! {
            joined = set.join_next() => match joined {
                None => break,
                Some(Ok(Ok(()))) => {
                    if splittable && first_err.is_none() && !fail_cancel.is_cancelled() {
                        if let Some(cell) = try_split(&table) {
                            spawn_worker(&mut set, cell, next_index);
                            next_index += 1;
                        }
                    }
                }
                Some(Ok(Err(e))) => {
                    if first_err.is_none() {
                        first_err = Some(e);
                    }
                }
                Some(Err(e)) => {
                    if first_err.is_none() {
                        first_err = Some(format!("task panicked: {e}"));
                        fail_cancel.cancel();
                    }
                }
            },
            _ = ticker.tick() => {
                tick_n += 1;
                let (segs, total) = snapshot_segments(&table);
                let now = Instant::now();
                let dt = now.duration_since(last_time).as_secs_f64();
                if dt > 0.0 {
                    let inst = (total.saturating_sub(last_bytes)) as f64 / dt;
                    speed_ema = if speed_ema == 0.0 { inst } else { 0.7 * speed_ema + 0.3 * inst };
                }
                last_bytes = total;
                last_time = now;
                sync_progress(d, segs, total, speed_ema);
                if ctx.pausing.load(Ordering::SeqCst) {
                    d.status = DownloadStatus::Pausing;
                }
                if tick_n % 4 == 0 {
                    let _ = ctx.db.lock().unwrap().upsert_download(d);
                }
                let _ = ctx.app.emit(EVENT_CHANGED, &*d);
            }
        }
    }

    // Final state sync from the table.
    let (segs, total) = snapshot_segments(&table);
    sync_progress(d, segs, total, 0.0);

    if ctx.cancel.is_cancelled() {
        // If the server can't resume, partial data is useless - start over next time.
        if !d.supports_ranges {
            for s in d.segment_states.iter_mut() {
                s.downloaded = 0;
            }
            d.downloaded_bytes = 0;
            d.progress = 0.0;
        }
        return Ok(false);
    }
    if let Some(e) = first_err {
        return Err(e);
    }

    // A no-range server may have served a different byte count than the
    // probe predicted (dynamic bodies); the bytes on disk are the real size.
    if !d.supports_ranges && total > 0 && d.size_bytes != total {
        d.size_bytes = total;
        d.progress = 100.0;
    }

    // 5. All segments done - move the temp file into place.
    d.status = DownloadStatus::Merging;
    let _ = ctx.app.emit(EVENT_CHANGED, &*d);
    let mut target = final_path(d);
    if target.exists() {
        target = dedupe_path(&target);
        if let Some(name) = target.file_name() {
            d.name = name.to_string_lossy().to_string();
        }
    }
    std::fs::rename(&tmp, &target).map_err(|e| format!("cannot finalize file: {e}"))?;
    if d.size_bytes == 0 {
        d.size_bytes = d.downloaded_bytes;
    }

    // Mark-of-the-Web: tag the file as internet-sourced so SmartScreen and
    // Defender apply the same scrutiny they would to a browser download.
    #[cfg(windows)]
    write_motw(&target, &d.url);

    Ok(true)
}

/// Mark-of-the-Web: tag a completed file as internet-sourced so SmartScreen
/// and Defender apply the same scrutiny they would to a browser download.
/// Only the origin goes into HostUrl - full URLs often carry signed auth
/// tokens in their query string, which shouldn't sit in an ADS next to the
/// file forever (browsers redact the same way).
#[cfg(windows)]
pub fn write_motw(target: &Path, url: &str) {
    let origin = reqwest::Url::parse(url)
        .ok()
        .map(|u| u.origin().ascii_serialization())
        .filter(|o| o != "null")
        .unwrap_or_else(|| "about:internet".into());
    let ads = format!("{}:Zone.Identifier", target.display());
    let content = format!("[ZoneTransfer]\r\nZoneId=3\r\nHostUrl={origin}/\r\n");
    let _ = std::fs::write(ads, content);
}

fn sync_progress(d: &mut Download, segs: Vec<Segment>, total: u64, speed: f64) {
    d.segment_states = segs;
    d.segments = (d.segment_states.len() as u32).max(1);
    d.downloaded_bytes = total;
    d.progress = if d.size_bytes > 0 {
        (total as f64 / d.size_bytes as f64 * 100.0).min(100.0)
    } else {
        0.0
    };
    d.speed_bytes_per_sec = speed as u64;
    d.eta_seconds = if speed > 1.0 && d.size_bytes > total {
        ((d.size_bytes - total) as f64 / speed) as u64
    } else {
        0
    };
    d.modified_at = now_millis();
}

struct ProbeResult {
    size: u64,
    supports_ranges: bool,
    file_name: Option<String>,
    etag: Option<String>,
    last_modified: Option<String>,
    content_type: Option<String>,
}

/// Give downloads that arrived without a Referer (manual adds, direct URL
/// navigations) one matching the URL's origin. Some WAF configurations
/// (observed on Cloudflare) refuse ranged requests that carry no Referer,
/// so a bare header set would break both the probe and segmented transfer.
/// Which captured browser headers survive an address change.
///
/// They were collected for the old address, so moving to another host must
/// not hand that host's session cookies (or its Referer) to the new one:
/// both are dropped and the referer is rebuilt from the new URL. A same-host
/// swap - the usual case, a re-signed CDN link - keeps the browser context
/// that made the original download work. An address that will not parse is
/// treated as a different host, which is the cautious reading.
fn carry_headers(
    old_url: &str,
    new_url: &str,
    headers: Vec<(String, String)>,
) -> Vec<(String, String)> {
    let old_host = host_of(old_url);
    if old_host.is_some() && old_host == host_of(new_url) {
        return headers;
    }
    headers
        .into_iter()
        .filter(|(k, _)| {
            !k.eq_ignore_ascii_case("cookie") && !k.eq_ignore_ascii_case("referer")
        })
        .collect()
}

/// Lowercased host of a URL, or None if it will not parse.
fn host_of(url: &str) -> Option<String> {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
}

fn ensure_referer(url: &str, headers: &mut Vec<(String, String)>) {
    if headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("referer"))
    {
        return;
    }
    if let Ok(u) = reqwest::Url::parse(url) {
        if let Some(host) = u.host_str() {
            let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
            headers.push((
                "referer".to_string(),
                format!("{}://{host}{port}/", u.scheme()),
            ));
        }
    }
}

/// Apply browser-captured headers (Cookie, Referer, User-Agent). Invalid
/// names/values are skipped rather than failing the download; reqwest strips
/// sensitive headers itself if a redirect leaves the original host.
fn with_headers(
    mut req: reqwest::RequestBuilder,
    headers: &[(String, String)],
) -> reqwest::RequestBuilder {
    for (k, v) in headers {
        if let (Ok(name), Ok(value)) = (
            header::HeaderName::from_bytes(k.as_bytes()),
            header::HeaderValue::from_str(v),
        ) {
            req = req.header(name, value);
        }
    }
    req
}

async fn probe_url(
    client: &reqwest::Client,
    url: &str,
    request_headers: &[(String, String)],
) -> Result<ProbeResult, String> {
    let mut resp = with_headers(client.get(url), request_headers)
        .header(header::RANGE, "bytes=0-0")
        .send()
        .await
        .map_err(|e| format!("connection failed: {e}"))?;
    // Some WAFs refuse a ranged request they would serve plain. Retry without
    // Range once; range support then comes from Accept-Ranges instead of the
    // 206 (headers only - the body is never read, so no full transfer here).
    let mut via_plain_retry = false;
    if !resp.status().is_success() {
        let ranged_status = resp.status();
        match with_headers(client.get(url), request_headers).send().await {
            Ok(r) if r.status().is_success() => {
                resp = r;
                via_plain_retry = true;
            }
            _ => return Err(format!("server returned {ranged_status}")),
        }
    }
    let status = resp.status();
    let file_name = filename_from_headers(resp.headers());
    let header_str = |name: header::HeaderName| {
        resp.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
    };
    let etag = header_str(header::ETAG);
    let last_modified = header_str(header::LAST_MODIFIED);
    let content_type = header_str(header::CONTENT_TYPE);
    if status == reqwest::StatusCode::PARTIAL_CONTENT {
        // Content-Range: bytes 0-0/123456
        let size = resp
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.rsplit('/').next())
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        Ok(ProbeResult {
            size,
            supports_ranges: size > 0,
            file_name,
            etag,
            last_modified,
            content_type,
        })
    } else {
        let size = resp.content_length().unwrap_or(0);
        // On the plain retry the server never saw our Range header, so its
        // Accept-Ranges claim is the only signal. A 200 to the ranged probe,
        // by contrast, is the server demonstrating it ignores Range - don't
        // trust Accept-Ranges there.
        let supports_ranges = via_plain_retry
            && size > 0
            && resp
                .headers()
                .get(header::ACCEPT_RANGES)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.eq_ignore_ascii_case("bytes"));
        Ok(ProbeResult {
            size,
            supports_ranges,
            file_name,
            etag,
            last_modified,
            content_type,
        })
    }
}

/// Map a Content-Type to a filename extension. Returns None for generic or
/// unrecognizable types (octet-stream and friends).
fn ext_for_content_type(ct: &str) -> Option<String> {
    let essence = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let (kind, sub) = essence.split_once('/')?;
    let mapped = match (kind, sub) {
        (_, "octet-stream") => return None,
        ("video", "x-matroska" | "matroska") => "mkv",
        ("video", "quicktime") => "mov",
        ("video", "x-msvideo") => "avi",
        ("audio", "mpeg") => "mp3",
        ("audio", "x-wav") => "wav",
        ("image", "jpeg") => "jpg",
        ("image", "svg+xml") => "svg",
        ("text", "plain") => "txt",
        ("text", "html") => "html",
        ("application", "x-msdownload" | "x-msdos-program") => "exe",
        ("application", "x-7z-compressed") => "7z",
        ("application", "vnd.rar" | "x-rar-compressed") => "rar",
        ("application", "gzip" | "x-gzip") => "gz",
        ("application", "x-tar") => "tar",
        ("application", "x-iso9660-image") => "iso",
        // mp4, mkv, webm, zip, pdf, png, json, … already look like extensions.
        _ => sub,
    };
    if !mapped.is_empty() && mapped.len() <= 5 && mapped.chars().all(|c| c.is_ascii_alphanumeric())
    {
        Some(mapped.to_string())
    } else {
        None
    }
}

/// Live byte range owned by one connection. `end` is atomic because the
/// monitor shrinks it when donating the tail of a slow segment to a freed
/// connection (re-splitting); the owning worker re-reads it every chunk.
struct SegCell {
    start: u64,
    end: AtomicU64,
    downloaded: AtomicU64,
}

type SegTable = Arc<Mutex<Vec<Arc<SegCell>>>>;

/// Hard cap on how many segments a download may fan out to over its
/// lifetime - bounds the persisted layout and the UI. Re-splitting stops on
/// its own long before this (remainders drop under 2×MIN_SEGMENT_BYTES).
const MAX_TOTAL_SEGMENTS: usize = 128;

fn unfinished_count(table: &SegTable) -> usize {
    table
        .lock()
        .unwrap()
        .iter()
        .filter(|c| c.start + c.downloaded.load(Ordering::Relaxed) <= c.end.load(Ordering::Relaxed))
        .count()
}

/// Consistent copy of the layout (for persistence/UI) plus the byte total.
fn snapshot_segments(table: &SegTable) -> (Vec<Segment>, u64) {
    let mut segs: Vec<Segment> = table
        .lock()
        .unwrap()
        .iter()
        .map(|c| Segment {
            start: c.start,
            end: c.end.load(Ordering::Relaxed),
            downloaded: c.downloaded.load(Ordering::Relaxed),
        })
        .collect();
    segs.sort_by_key(|s| s.start);
    let total = segs.iter().map(|s| s.downloaded).sum();
    (segs, total)
}

/// Split the unfinished segment with the most bytes left and hand its second
/// half to a new connection. Returns None when nothing is worth splitting:
/// every remainder is under 2×MIN_SEGMENT_BYTES (both halves must stay
/// useful) or the table hit its cap.
///
/// Only the monitor task splits, so a donor's `end` moves once at a time.
/// The split point sits ≥ MIN_SEGMENT_BYTES ahead of the donor's position at
/// selection time and there is no await between the load and the store, so
/// the donor cannot cross it mid-split; even a pathological overlap would
/// only rewrite identical bytes (both sides fetch the same validated URL).
fn try_split(table: &SegTable) -> Option<Arc<SegCell>> {
    let mut table = table.lock().unwrap();
    if table.len() >= MAX_TOTAL_SEGMENTS {
        return None;
    }
    let mut best: Option<(usize, u64)> = None;
    for (i, c) in table.iter().enumerate() {
        let end = c.end.load(Ordering::Relaxed);
        let pos = c.start + c.downloaded.load(Ordering::Relaxed);
        if pos > end {
            continue; // finished
        }
        let remaining = end - pos + 1;
        if remaining >= 2 * MIN_SEGMENT_BYTES && best.map_or(true, |(_, r)| remaining > r) {
            best = Some((i, remaining));
        }
    }
    let (i, _) = best?;
    let donor = &table[i];
    let end = donor.end.load(Ordering::Relaxed);
    let pos = donor.start + donor.downloaded.load(Ordering::Relaxed);
    let remaining = (end + 1).saturating_sub(pos);
    if remaining < 2 * MIN_SEGMENT_BYTES {
        return None;
    }
    // `downloaded` can trail the worker's buffered write position by up to
    // WRITE_BUFFER_BYTES, and each half here is at least MIN_SEGMENT_BYTES
    // (the same size), so the split point never lands behind bytes the donor
    // has already written.
    let mid = pos + remaining / 2;
    donor.end.store(mid - 1, Ordering::Relaxed);
    let cell = Arc::new(SegCell {
        start: mid,
        end: AtomicU64::new(end),
        downloaded: AtomicU64::new(0),
    });
    table.push(cell.clone());
    Some(cell)
}

fn plan_segments(size: u64, supports_ranges: bool, wanted: u32) -> Vec<Segment> {
    if !supports_ranges || size == 0 {
        return vec![Segment {
            start: 0,
            end: if size > 0 { size - 1 } else { 0 },
            downloaded: 0,
        }];
    }
    let max_by_size = (size / MIN_SEGMENT_BYTES).max(1);
    let n = (wanted as u64).clamp(1, 32).min(max_by_size);
    let chunk = size / n;
    (0..n)
        .map(|i| {
            let start = i * chunk;
            let end = if i == n - 1 { size - 1 } else { (i + 1) * chunk - 1 };
            Segment {
                start,
                end,
                downloaded: 0,
            }
        })
        .collect()
}

/// Flush buffered bytes to the file and publish the new resumable offset.
///
/// `cell.downloaded` is the resume cursor, and the saved segment layout is
/// built from it, so it must only cover bytes that actually reached the file.
/// Counting a buffered write would let a hard kill (or a short-lived write
/// error) leave a hole that the next resume skips over.
async fn flush_segment<W: AsyncWrite + Unpin>(
    file: &mut BufWriter<W>,
    cell: &SegCell,
    durable: &mut u64,
    written: u64,
    index: usize,
) -> Result<(), String> {
    file.flush()
        .await
        .map_err(|e| format!("segment {index}: flush failed: {e}"))?;
    *durable = written;
    // A re-split can shrink this segment below bytes already written. Publish
    // no more than the range length so the summed progress never counts those
    // bytes twice, once here and once in the segment that took over the tail.
    let range_len = cell
        .end
        .load(Ordering::Relaxed)
        .saturating_add(1)
        .saturating_sub(cell.start);
    cell.downloaded
        .store(written.min(range_len), Ordering::Relaxed);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn download_segment(
    client: reqwest::Client,
    url: String,
    tmp: PathBuf,
    cell: Arc<SegCell>,
    index: usize,
    limiter: Arc<RateLimiter>,
    task_limiter: Arc<RateLimiter>,
    token: CancellationToken,
    supports_ranges: bool,
    if_range: Option<String>,
    request_headers: Arc<Vec<(String, String)>>,
) -> Result<(), String> {
    // The owned range can shrink while this runs (re-splitting donates this
    // segment's tail to a freed connection), so the target length is re-read
    // from the cell every chunk rather than captured once.
    let ranged_target = || (cell.end.load(Ordering::Relaxed) + 1).saturating_sub(cell.start);
    // A no-range body's target comes from that response's own Content-Length
    // instead (set after send; None = a clean EOF is the completion signal).
    let mut body_expected: Option<u64> = None;

    let mut done = cell.downloaded.load(Ordering::Relaxed);
    // Bytes confirmed on disk; `done` may be ahead while they sit in BufWriter.
    let mut durable = done;
    let mut last_flush = Instant::now();
    if supports_ranges && done >= ranged_target() {
        return Ok(());
    }

    let mut attempts: u32 = 0;
    'attempt: loop {
        if token.is_cancelled() {
            return Ok(());
        }
        // A split may have shrunk this range to what's already written while
        // we were retrying; asking for bytes={start+done}-{end} would then be
        // an empty (416) range (#69).
        if supports_ranges && done >= ranged_target() {
            return Ok(());
        }
        if attempts > 0 {
            tokio::select! {
                _ = token.cancelled() => return Ok(()),
                _ = tokio::time::sleep(Duration::from_secs(2u64.pow(attempts.min(4)))) => {}
            }
        }
        attempts += 1;

        let mut req = with_headers(client.get(&url), &request_headers);
        if supports_ranges {
            req = req.header(
                header::RANGE,
                format!(
                    "bytes={}-{}",
                    cell.start + done,
                    cell.end.load(Ordering::Relaxed)
                ),
            );
            if let Some(v) = &if_range {
                req = req.header(header::IF_RANGE, v);
            }
        } else if done > 0 {
            // Can't resume mid-stream on a no-range server: start over.
            done = 0;
            durable = 0;
            cell.downloaded.store(0, Ordering::Relaxed);
        }

        let resp = tokio::select! {
            _ = token.cancelled() => return Ok(()),
            r = req.send() => r,
        };
        let mut resp = match resp.and_then(|r| r.error_for_status()) {
            Ok(r) => r,
            Err(e) => {
                if attempts >= 4 {
                    return Err(format!("segment {index}: {e}"));
                }
                continue 'attempt;
            }
        };
        if supports_ranges && resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            return Err(format!("segment {index}: server ignored range request"));
        }
        if !supports_ranges {
            // A no-range server can serve a body that differs from the probe's
            // (the probe carried a Range header some servers vary on). This
            // response's own Content-Length is the real target; without one,
            // EOF is the completion signal - hyper errors on premature close,
            // so a clean EOF genuinely means the body is complete.
            body_expected = resp.content_length().filter(|cl| *cl > 0);
        }

        let file = tokio::fs::OpenOptions::new()
            .write(true)
            .open(&tmp)
            .await
            .map_err(|e| format!("cannot open file: {e}"))?;
        let mut file = BufWriter::with_capacity(WRITE_BUFFER_BYTES, file);
        file.seek(SeekFrom::Start(cell.start + done))
            .await
            .map_err(|e| e.to_string())?;

        loop {
            let chunk = tokio::select! {
                _ = token.cancelled() => {
                    flush_segment(&mut file, &cell, &mut durable, done, index).await?;
                    return Ok(());
                }
                c = tokio::time::timeout(Duration::from_secs(60), resp.chunk()) => c,
            };
            let chunk = match chunk {
                Err(_) => {
                    // Stalled for 60s - retry from the current offset. Flush
                    // first so the retry request starts at bytes we kept.
                    flush_segment(&mut file, &cell, &mut durable, done, index).await?;
                    if attempts >= 4 {
                        return Err(format!("segment {index}: connection stalled"));
                    }
                    continue 'attempt;
                }
                Ok(Err(e)) => {
                    flush_segment(&mut file, &cell, &mut durable, done, index).await?;
                    if attempts >= 4 {
                        return Err(format!("segment {index}: {e}"));
                    }
                    continue 'attempt;
                }
                Ok(Ok(c)) => c,
            };
            match chunk {
                Some(bytes) => {
                    limiter.acquire(bytes.len() as u64, &token).await;
                    task_limiter.acquire(bytes.len() as u64, &token).await;
                    let expected = if supports_ranges {
                        Some(ranged_target())
                    } else {
                        body_expected
                    };
                    // Never write past our range - the boundary may have
                    // moved closer since the request went out (re-splitting),
                    // and sloppy servers overshoot.
                    let bytes = if let Some(exp) = expected {
                        if done >= exp {
                            flush_segment(&mut file, &cell, &mut durable, done, index).await?;
                            return Ok(());
                        }
                        let remaining = exp - done;
                        if (bytes.len() as u64) > remaining {
                            bytes.slice(0..remaining as usize)
                        } else {
                            bytes
                        }
                    } else {
                        bytes
                    };
                    if bytes.is_empty() {
                        continue;
                    }
                    file.write_all(&bytes)
                        .await
                        .map_err(|e| format!("write failed: {e}"))?;
                    done += bytes.len() as u64;
                    // Batching is worth it only until the buffer fills or the
                    // UI has waited a beat: flushing here keeps the saved
                    // resume point within one buffer of what the user sees.
                    if done - durable >= WRITE_BUFFER_BYTES as u64
                        || last_flush.elapsed() >= FLUSH_INTERVAL
                    {
                        flush_segment(&mut file, &cell, &mut durable, done, index).await?;
                        last_flush = Instant::now();
                    }
                    // Data is flowing again - only consecutive dead attempts
                    // should count toward the retry limit, or multi-hour
                    // downloads die from a handful of scattered hiccups.
                    attempts = 0;
                    let expected = if supports_ranges {
                        Some(ranged_target())
                    } else {
                        body_expected
                    };
                    if let Some(exp) = expected {
                        if done >= exp {
                            flush_segment(&mut file, &cell, &mut durable, done, index).await?;
                            if !supports_ranges {
                                // Preallocation used the probe's size; cut
                                // any stale tail past the real body.
                                let _ = file.get_mut().set_len(done).await;
                            }
                            return Ok(());
                        }
                    }
                }
                None => {
                    flush_segment(&mut file, &cell, &mut durable, done, index).await?;
                    let expected = if supports_ranges {
                        Some(ranged_target())
                    } else {
                        body_expected
                    };
                    match expected {
                        Some(exp) if done < exp => {
                            if attempts >= 4 {
                                return Err(format!("segment {index}: connection closed early"));
                            }
                            continue 'attempt;
                        }
                        _ => {
                            if !supports_ranges {
                                let _ = file.get_mut().set_len(done).await;
                            }
                            return Ok(());
                        }
                    }
                }
            }
        }
    }
}

// ---------- rate limiter ----------

pub struct RateLimiter {
    limit_bps: AtomicU64,
    state: tokio::sync::Mutex<LimiterState>,
}

struct LimiterState {
    tokens: f64,
    last: Instant,
}

impl RateLimiter {
    fn new(limit_bps: u64) -> Self {
        RateLimiter {
            limit_bps: AtomicU64::new(limit_bps),
            state: tokio::sync::Mutex::new(LimiterState {
                tokens: 0.0,
                last: Instant::now(),
            }),
        }
    }

    fn set_limit(&self, limit_bps: u64) {
        self.limit_bps.store(limit_bps, Ordering::Relaxed);
    }

    async fn acquire(&self, n: u64, token: &CancellationToken) {
        loop {
            let limit = self.limit_bps.load(Ordering::Relaxed);
            if limit == 0 {
                return;
            }
            {
                let mut st = self.state.lock().await;
                let now = Instant::now();
                let dt = now.duration_since(st.last).as_secs_f64();
                st.last = now;
                // Cap the bucket at one second of budget to avoid bursts.
                st.tokens = (st.tokens + dt * limit as f64).min(limit as f64);
                if st.tokens >= n as f64 {
                    st.tokens -= n as f64;
                    return;
                }
            }
            tokio::select! {
                _ = token.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
        }
    }
}

// ---------- path & name helpers ----------

/// The download's folder is reachable but its file is not there.
fn file_is_missing(d: &Download) -> bool {
    !d.save_path.trim().is_empty() && Path::new(&d.save_path).is_dir() && !final_path(d).exists()
}

pub fn final_path(d: &Download) -> PathBuf {
    Path::new(&d.save_path).join(&d.name)
}

/// Mark the temp file sparse before it is sized (#52). NTFS otherwise zero-
/// fills everything below a write past the data written so far, inside that
/// one write call: the connection starting near the end of a 20 GB file
/// blocks for minutes on a hard drive, and the blocked write holds up pause
/// and even Task Manager's End task. Sparse files skip the zero-fill.
/// Best effort: on a file system without sparse support it just stays slow.
/// (Linux file systems already leave the gap unwritten.)
#[cfg(windows)]
fn mark_sparse(file: &std::fs::File) {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Ioctl::FSCTL_SET_SPARSE;
    use windows::Win32::System::IO::DeviceIoControl;
    let mut returned = 0u32;
    // SAFETY: a valid open handle and no in/out buffers (the default
    // FILE_SET_SPARSE_BUFFER means "make sparse").
    let _ = unsafe {
        DeviceIoControl(
            HANDLE(file.as_raw_handle()),
            FSCTL_SET_SPARSE,
            None,
            0,
            None,
            0,
            Some(&mut returned),
            None,
        )
    };
}

#[cfg(not(windows))]
fn mark_sparse(_file: &std::fs::File) {}

pub fn temp_path(d: &Download) -> PathBuf {
    Path::new(&d.save_path).join(format!("{}{}", d.name, TEMP_SUFFIX))
}

fn dedupe_path(path: &Path) -> PathBuf {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "download".into());
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    for i in 1..1000 {
        let candidate = dir.join(format!("{stem} ({i}){ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{stem} ({}){ext}", uuid::Uuid::new_v4()))
}

pub fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if (c as u32) < 0x20 => '_',
            c => c,
        })
        .collect();
    let mut cleaned = cleaned.trim().trim_matches('.').to_string();
    // Windows reserved device names (CON, NUL, COM1…) are special even with
    // an extension ("CON.txt"); prefix rather than fight the Win32 namespace.
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
        "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let stem = cleaned.split('.').next().unwrap_or("").trim();
    if RESERVED.iter().any(|r| stem.eq_ignore_ascii_case(r)) {
        cleaned = format!("_{cleaned}");
    }
    if cleaned.chars().count() > MAX_NAME_CHARS {
        let ext = Path::new(&cleaned)
            .extension()
            .map(|e| e.to_string_lossy().to_string())
            .filter(|e| e.chars().count() <= 12)
            .map(|e| format!(".{e}"))
            .unwrap_or_default();
        let stem: String = cleaned
            .chars()
            .take(MAX_NAME_CHARS - ext.chars().count())
            .collect();
        cleaned = format!("{}{ext}", stem.trim_end_matches(['.', ' ']));
    }
    if cleaned.is_empty() {
        "download".into()
    } else {
        cleaned
    }
}

fn filename_from_url(url: &str) -> String {
    let no_query = url.split(['?', '#']).next().unwrap_or(url);
    let last = no_query.rsplit('/').next().unwrap_or("");
    let decoded = percent_decode(last);
    let name = sanitize_filename(&decoded);
    if name == "download" || name.is_empty() {
        "download".into()
    } else {
        name
    }
}

fn filename_from_headers(headers: &header::HeaderMap) -> Option<String> {
    let cd = headers.get(header::CONTENT_DISPOSITION)?.to_str().ok()?;
    // filename*=UTF-8''encoded takes priority over filename="plain"
    for part in cd.split(';') {
        let part = part.trim();
        if let Some(rest) = part.strip_prefix("filename*=") {
            let rest = rest.trim_matches('"');
            let encoded = rest.splitn(2, "''").nth(1).unwrap_or(rest);
            let decoded = percent_decode(encoded);
            if !decoded.is_empty() {
                return Some(decoded);
            }
        }
    }
    for part in cd.split(';') {
        let part = part.trim();
        if let Some(rest) = part.strip_prefix("filename=") {
            let name = rest.trim_matches('"').trim();
            if !name.is_empty() {
                return Some(name.to_string());
            }
        }
    }
    None
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h = (bytes[i + 1] as char).to_digit(16);
            let l = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (h, l) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resumable(size: u64, etag: Option<&str>, date: Option<&str>) -> Download {
        Download {
            id: "id".into(),
            name: "f.bin".into(),
            url: "https://example.com/f.bin".into(),
            file_type: "other".into(),
            size_bytes: size,
            downloaded_bytes: size / 4,
            progress: 25.0,
            speed_bytes_per_sec: 0,
            eta_seconds: 0,
            status: DownloadStatus::Downloading,
            segments: 8,
            modified_at: 0,
            save_path: String::new(),
            supports_ranges: true,
            error: None,
            created_at: 0,
            start_at: None,
            kind: "http".into(),
            speed_limit_kbps: 0,
            video_format: None,
            etag: etag.map(Into::into),
            last_modified: date.map(Into::into),
            segment_states: Vec::new(),
            request_headers: Vec::new(),
            queue_order: None,
            subtitle_lang: None,
        }
    }

    #[test]
    fn a_206_keeps_progress() {
        let d = resumable(1000, Some("\"a\""), None);
        let v = resume_verdict(reqwest::StatusCode::PARTIAL_CONTENT, Some(1), Some("\"a\""), None, &d);
        assert_eq!(v, ResumeVerdict::Unchanged);
    }

    #[test]
    fn a_200_for_the_same_file_keeps_progress() {
        // Server ignored If-Range: whole body, same size, same ETag.
        let d = resumable(1000, Some("\"a\""), Some("Sat, 24 Oct 2026 05:12:51 GMT"));
        let v = resume_verdict(reqwest::StatusCode::OK, Some(1000), Some("\"a\""), None, &d);
        assert_eq!(v, ResumeVerdict::IgnoredIfRange);
        // Same size and same date also counts (ETag can differ between CDN edges).
        let v = resume_verdict(
            reqwest::StatusCode::OK,
            Some(1000),
            Some("\"other-edge\""),
            Some("Sat, 24 Oct 2026 05:12:51 GMT"),
            &d,
        );
        assert_eq!(v, ResumeVerdict::IgnoredIfRange);
    }

    #[test]
    fn a_200_for_a_different_file_resets() {
        let d = resumable(1000, Some("\"a\""), Some("Sat, 24 Oct 2026 05:12:51 GMT"));
        // New size.
        let v = resume_verdict(reqwest::StatusCode::OK, Some(2000), Some("\"a\""), None, &d);
        assert_eq!(v, ResumeVerdict::Changed);
        // Same size but new validators.
        let v = resume_verdict(reqwest::StatusCode::OK, Some(1000), Some("\"b\""), Some("Sun, 25 Oct 2026 00:00:00 GMT"), &d);
        assert_eq!(v, ResumeVerdict::Changed);
        // No length to compare: can't prove it's the same file.
        let v = resume_verdict(reqwest::StatusCode::OK, None, Some("\"a\""), None, &d);
        assert_eq!(v, ResumeVerdict::Changed);
    }

    fn hdrs() -> Vec<(String, String)> {
        vec![
            ("Cookie".into(), "session=secret".into()),
            ("Referer".into(), "https://cdn.example.com/".into()),
            ("User-Agent".into(), "Apex".into()),
        ]
    }

    #[test]
    fn a_resigned_link_on_the_same_host_keeps_its_browser_context() {
        let kept = carry_headers(
            "https://cdn.example.com/f.bin?token=old",
            "https://cdn.example.com/f.bin?token=new",
            hdrs(),
        );
        assert_eq!(kept.len(), 3);
    }

    #[test]
    fn moving_to_another_host_drops_cookies_and_referer() {
        let kept = carry_headers(
            "https://cdn.example.com/f.bin",
            "https://other.example.net/f.bin",
            hdrs(),
        );
        assert_eq!(kept.len(), 1);
        assert!(kept.iter().all(|(k, _)| k == "User-Agent"));
    }

    #[test]
    fn host_comparison_ignores_case_and_unparseable_urls() {
        // Same host, different casing: still the same session.
        assert_eq!(
            carry_headers("https://CDN.Example.com/a", "https://cdn.example.com/b", hdrs()).len(),
            3
        );
        // Junk in either slot is treated as a different host.
        assert_eq!(carry_headers("not a url", "https://cdn.example.com/b", hdrs()).len(), 1);
        assert_eq!(carry_headers("https://cdn.example.com/a", "not a url", hdrs()).len(), 1);
    }

    #[test]
    fn queue_moves_land_where_expected() {
        // Queue of five, moving the middle item.
        assert_eq!(queue_target(2, 4, "top"), Ok(0));
        assert_eq!(queue_target(2, 4, "up"), Ok(1));
        assert_eq!(queue_target(2, 4, "down"), Ok(3));
        assert_eq!(queue_target(2, 4, "bottom"), Ok(4));
    }

    #[test]
    fn queue_moves_stay_put_at_the_ends() {
        // Nothing above the head or below the tail: the move is a no-op
        // rather than an error, so a menu click at the end does nothing.
        assert_eq!(queue_target(0, 4, "up"), Ok(0));
        assert_eq!(queue_target(0, 4, "top"), Ok(0));
        assert_eq!(queue_target(4, 4, "down"), Ok(4));
        assert_eq!(queue_target(4, 4, "bottom"), Ok(4));
        // A queue of one has nowhere to go in any direction.
        for dir in ["top", "up", "down", "bottom"] {
            assert_eq!(queue_target(0, 0, dir), Ok(0));
        }
    }

    #[test]
    fn unknown_queue_move_is_rejected() {
        assert!(queue_target(1, 3, "sideways").is_err());
    }

    #[test]
    fn sanitize_strips_path_traversal() {
        assert_eq!(sanitize_filename("../../evil.exe"), "_.._evil.exe");
        assert_eq!(sanitize_filename("..\\..\\evil.exe"), "_.._evil.exe");
        assert_eq!(
            sanitize_filename("/Windows/System32/cmd.exe"),
            "_Windows_System32_cmd.exe"
        );
        assert!(!sanitize_filename("a/../b").contains('/'));
    }

    #[test]
    fn sanitize_neutralizes_reserved_device_names() {
        assert_eq!(sanitize_filename("CON"), "_CON");
        assert_eq!(sanitize_filename("con.txt"), "_con.txt");
        assert_eq!(sanitize_filename("NUL.tar.gz"), "_NUL.tar.gz");
        assert_eq!(sanitize_filename("COM1.log"), "_COM1.log");
        assert_eq!(sanitize_filename("LpT9"), "_LpT9");
        // Similar-but-legal names pass through untouched.
        assert_eq!(sanitize_filename("CONFIG.txt"), "CONFIG.txt");
        assert_eq!(sanitize_filename("COM10.txt"), "COM10.txt");
        assert_eq!(sanitize_filename("console.log"), "console.log");
    }

    #[test]
    fn sanitize_handles_control_chars_and_empties() {
        assert_eq!(sanitize_filename("a\r\nb\x00c"), "a__b_c");
        assert_eq!(sanitize_filename(""), "download");
        assert_eq!(sanitize_filename("..."), "download");
        assert_eq!(sanitize_filename("   "), "download");
    }

    #[test]
    fn filename_from_url_ignores_query_and_decodes() {
        assert_eq!(
            filename_from_url("https://x.com/dl/setup.exe?token=secret#frag"),
            "setup.exe"
        );
        assert_eq!(
            filename_from_url("https://x.com/f/My%20File.zip"),
            "My File.zip"
        );
        assert_eq!(filename_from_url("https://x.com/"), "download");
    }

    #[test]
    fn flush_errors_do_not_advance_the_resume_cursor() {
        use std::io;
        use std::pin::Pin;
        use std::task::{Context, Poll};

        struct FullDisk;
        impl AsyncWrite for FullDisk {
            fn poll_write(
                self: Pin<&mut Self>,
                _: &mut Context<'_>,
                _: &[u8],
            ) -> Poll<io::Result<usize>> {
                Poll::Ready(Err(io::Error::other("disk full")))
            }
            fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
                Poll::Ready(Err(io::Error::other("disk full")))
            }
            fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
                Poll::Ready(Ok(()))
            }
        }

        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(async {
            let cell = SegCell {
                start: 0,
                end: AtomicU64::new(1024),
                downloaded: AtomicU64::new(0),
            };
            let mut file = BufWriter::with_capacity(WRITE_BUFFER_BYTES, FullDisk);
            let mut durable = 0;
            let err = flush_segment(&mut file, &cell, &mut durable, 512, 3)
                .await
                .unwrap_err();
            assert!(err.contains("flush failed"), "unexpected error: {err}");
            assert_eq!(durable, 0);
            assert_eq!(cell.downloaded.load(Ordering::Relaxed), 0);
        });
    }

    #[test]
    fn published_progress_never_exceeds_the_split_range() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(async {
            // 100..=199 is 100 bytes; `written` is past where a re-split moved
            // the end, so only the range length may be published.
            let cell = SegCell {
                start: 100,
                end: AtomicU64::new(199),
                downloaded: AtomicU64::new(0),
            };
            let mut file = BufWriter::with_capacity(16, tokio::io::sink());
            let mut durable = 0;
            flush_segment(&mut file, &cell, &mut durable, 250, 0)
                .await
                .unwrap();
            assert_eq!(durable, 250);
            assert_eq!(cell.downloaded.load(Ordering::Relaxed), 100);
        });
    }

    #[cfg(windows)]
    #[test]
    fn preallocated_temp_file_is_sparse_and_far_writes_are_fast() {
        use std::io::{Seek, SeekFrom, Write};
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_SPARSE_FILE: u32 = 0x200;
        let size = 8u64 << 30;
        let path = std::env::temp_dir().join(format!("apex-sparse-{}.adm", std::process::id()));
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .open(&path)
            .unwrap();
        super::mark_sparse(&file);
        file.set_len(size).unwrap();
        let sparse = file.metadata().unwrap().file_attributes() & FILE_ATTRIBUTE_SPARSE_FILE != 0;

        // The last connection's first write: without the sparse flag NTFS
        // zero-fills ~8 GB inside this call (seconds on NVMe, minutes on HDD).
        let started = std::time::Instant::now();
        file.seek(SeekFrom::Start(size - 4096)).unwrap();
        file.write_all(&[1u8; 4096]).unwrap();
        file.sync_all().unwrap();
        let took = started.elapsed();
        drop(file);
        let _ = std::fs::remove_file(&path);

        assert!(sparse, "temp file should carry the sparse attribute");
        assert!(took < std::time::Duration::from_millis(500), "far write took {took:?}");
    }
}
