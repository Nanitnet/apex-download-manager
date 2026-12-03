import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  DiskUsage,
  Download,
  QueueMove,
  PendingCapture,
  Segment,
  Settings,
  ToolsProgress,
  ToolsStatus,
  VideoProbe,
  YtdlpUpdateCheck,
} from "@/types";

/** Wire format: dates come across as unix millis. */
interface RawDownload extends Omit<Download, "modifiedAt" | "createdAt"> {
  modifiedAt: number;
  createdAt: number;
}

function toDownload(raw: RawDownload): Download {
  return {
    ...raw,
    modifiedAt: new Date(raw.modifiedAt),
    createdAt: new Date(raw.createdAt),
  };
}

/** UI flags kept in the backend DB (see get_ui_value in commands.rs). */
export type UiKey = "lastSeenVersion" | "showWhatsNew" | "theme";

export const backend = {
  async listDownloads(): Promise<Download[]> {
    const raw = await invoke<RawDownload[]>("list_downloads");
    return raw.map(toDownload);
  },

  async addDownload(
    url: string,
    saveDir?: string,
    fileName?: string
  ): Promise<Download> {
    const raw = await invoke<RawDownload>("add_download", {
      url,
      saveDir: saveDir || null,
      fileName: fileName || null,
    });
    return toDownload(raw);
  },

  pauseDownload: (id: string) => invoke<void>("pause_download", { id }),
  resumeDownload: (id: string) => invoke<void>("resume_download", { id }),
  restartDownload: (id: string) => invoke<void>("restart_download", { id }),
  scheduleDownload: (id: string, startAt: number | null) =>
    invoke<void>("schedule_download", { id, startAt }),
  moveInQueue: (id: string, direction: QueueMove) =>
    invoke<void>("move_in_queue", { id, direction }),
  setDownloadUrl: (id: string, url: string) =>
    invoke<void>("set_download_url", { id, url }),
  setDownloadSpeedLimit: (id: string, kbps: number) =>
    invoke<void>("set_download_speed_limit", { id, kbps }),
  getDownloadSegments: (id: string) =>
    invoke<Segment[]>("get_download_segments", { id }),
  computeChecksum: (id: string) => invoke<string>("compute_checksum", { id }),
  listPendingCaptures: () =>
    invoke<PendingCapture[]>("list_pending_captures"),
  resolveCapture: (
    id: string,
    approved: boolean,
    saveDir?: string,
    fileName?: string
  ) =>
    invoke<RawDownload | null>("resolve_capture", {
      id,
      approved,
      saveDir: saveDir || null,
      fileName: fileName || null,
    }),
  listProgressTracked: () => invoke<string[]>("list_progress_tracked"),
  dismissProgress: () => invoke<void>("dismiss_progress"),
  fitProgressWindow: (height: number) => invoke<void>("fit_progress_window", { height }),
  openMainWindow: () => invoke<void>("open_main_window"),
  executeQueueAction: (action: string) =>
    invoke<void>("execute_queue_action", { action }),
  removeDownload: (id: string, deleteFile: boolean) =>
    invoke<void>("remove_download", { id, deleteFile }),
  pauseAll: () => invoke<void>("pause_all"),
  resumeAll: () => invoke<void>("resume_all"),
  retryFailed: () => invoke<void>("retry_failed"),
  missingFiles: () => invoke<string[]>("missing_files"),
  updaterEnabled: () => invoke<boolean>("updater_enabled"),
  extensionPaired: () => invoke<boolean>("extension_paired"),
  openDownload: (id: string) => invoke<void>("open_download", { id }),
  showInFolder: (id: string) => invoke<void>("show_in_folder", { id }),
  openLogFolder: () => invoke<void>("open_log_folder"),

  // --- Video grabber (yt-dlp) ---
  ytdlpStatus: () => invoke<ToolsStatus>("ytdlp_status"),
  ytdlpCheckUpdate: () => invoke<YtdlpUpdateCheck>("ytdlp_check_update"),
  installYtdlp: () => invoke<ToolsStatus>("install_ytdlp"),
  installFfmpeg: () => invoke<ToolsStatus>("install_ffmpeg"),
  installDeno: () => invoke<ToolsStatus>("install_deno"),
  probeVideo: (url: string, useBrowserCookies = false) =>
    invoke<VideoProbe>("probe_video", { url, useBrowserCookies }),
  async addVideo(
    url: string,
    title: string,
    ext: string,
    selector: string,
    saveDir?: string,
    subtitleLang?: string
  ): Promise<Download> {
    const raw = await invoke<RawDownload>("add_video", {
      url,
      title,
      ext,
      selector,
      saveDir: saveDir || null,
      subtitleLang: subtitleLang || null,
    });
    return toDownload(raw);
  },
  onToolsProgress(cb: (p: ToolsProgress) => void): Promise<UnlistenFn> {
    return listen<ToolsProgress>("tools:progress", (e) => cb(e.payload));
  },

  getSettings: () => invoke<Settings>("get_settings"),
  regenerateCaptureToken: () => invoke<Settings>("regenerate_capture_token"),
  allowCaptureHost: (host: string) =>
    invoke<Settings>("allow_capture_host", { host }),
  diskFree: (dir: string) => invoke<number>("disk_free", { dir }),
  updateSettings: (settings: Settings) =>
    invoke<Settings>("update_settings", { settings }),
  getDiskUsage: () => invoke<DiskUsage>("get_disk_usage"),
  getUiValue: (key: UiKey) => invoke<string | null>("get_ui_value", { key }),
  setUiValue: (key: UiKey, value: string | null) =>
    invoke<void>("set_ui_value", { key, value }),

  onThemeChanged(cb: (value: string | null) => void): Promise<UnlistenFn> {
    return listen<string | null>("theme:changed", (e) => cb(e.payload));
  },

  onDownloadChanged(cb: (d: Download) => void): Promise<UnlistenFn> {
    return listen<RawDownload>("download:changed", (e) => cb(toDownload(e.payload)));
  },

  onDownloadRemoved(cb: (id: string) => void): Promise<UnlistenFn> {
    return listen<string>("download:removed", (e) => cb(e.payload));
  },

  onClipboardUrl(cb: (url: string) => void): Promise<UnlistenFn> {
    return listen<string>("clipboard:url", (e) => cb(e.payload));
  },

  /** The Add URL global hotkey (Ctrl+Shift+Alt+A) was pressed. */
  onHotkeyAddUrl(cb: () => void): Promise<UnlistenFn> {
    return listen("hotkey:add-url", () => cb());
  },

  onExtensionPaired(cb: () => void): Promise<UnlistenFn> {
    return listen("extension:paired", () => cb());
  },

  /** Extension "grab video from this page" hand-off (capture server /grab). */
  onGrabVideo(
    cb: (grab: { url: string; hasCookies: boolean }) => void
  ): Promise<UnlistenFn> {
    return listen<{ url: string; hasCookies: boolean }>("grab:video", (e) =>
      cb(e.payload)
    );
  },

  onQueueEmpty(cb: (action: string) => void): Promise<UnlistenFn> {
    return listen<string>("queue:empty", (e) => cb(e.payload));
  },

  onCapturePending(cb: (c: PendingCapture) => void): Promise<UnlistenFn> {
    return listen<PendingCapture>("capture:pending", (e) => cb(e.payload));
  },

  /** A browser capture started downloading: show it in the progress window. */
  onProgressTrack(cb: (id: string) => void): Promise<UnlistenFn> {
    return listen<string>("progress:track", (e) => cb(e.payload));
  },

  /** A staged capture's probe finished: real file name / size are known. */
  onCaptureUpdated(cb: (c: PendingCapture) => void): Promise<UnlistenFn> {
    return listen<PendingCapture>("capture:updated", (e) => cb(e.payload));
  },

  /** Tell Rust the main window has painted, so it can un-hide it. */
  signalFrontendReady: () => invoke<void>("signal_frontend_ready"),
};
