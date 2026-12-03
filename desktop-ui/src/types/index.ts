export type DownloadStatus =
  | "downloading"
  | "pausing"
  | "paused"
  | "completed"
  | "failed"
  | "queued"
  | "merging";

/** Where to move a waiting download, relative to the rest of the queue. */
export type QueueMove = "top" | "up" | "down" | "bottom";

export interface Download {
  id: string;
  name: string;
  url: string;
  type: string;
  sizeBytes: number;
  downloadedBytes: number;
  progress: number;
  speedBytesPerSec: number;
  etaSeconds: number;
  status: DownloadStatus;
  segments: number;
  modifiedAt: Date;
  createdAt: Date;
  savePath: string;
  supportsRanges: boolean;
  error?: string;
  /** Unix millis; when set and in the future the download is scheduled. */
  startAt: number | null;
  /** "http" = segmented engine, "video" = fetched via yt-dlp. */
  kind: "http" | "video";
  /** Per-download speed cap in KB/s; 0 = uncapped (global limit still applies). */
  speedLimitKbps: number;
  /** yt-dlp format selector (kind === "video"). */
  videoFormat?: string;
  /** Live per-connection layout; grows while re-splitting is active. */
  segmentStates?: Segment[];
  /** Position in the waiting queue; null until the download is reordered. */
  queueOrder: number | null;
}

export type Category =
  | "Video"
  | "Music"
  | "Programs"
  | "Archives"
  | "Documents"
  | "Images"
  | "Other";

export type QueueDoneAction = "none" | "sleep" | "hibernate" | "shutdown";

export interface Settings {
  downloadDir: string;
  maxConcurrent: number;
  segmentsPerDownload: number;
  /** 0 = unlimited */
  speedLimitKbps: number;
  /** "" = direct connection; http://, https:// or socks5:// URL otherwise. */
  proxyUrl: string;
  notifyOnComplete: boolean;
  /** System notification sound with the "Download complete" toast. */
  soundOnComplete: boolean;
  /** Ctrl+Shift+Alt+P (pause/resume all) and Ctrl+Shift+Alt+A (Add URL). */
  globalHotkeys: boolean;
  watchClipboard: boolean;
  removeCompleted: boolean;
  autoOrganize: boolean;
  queueDoneAction: QueueDoneAction;
  captureEnabled: boolean;
  captureConfirm: boolean;
  capturePort: number;
  captureToken: string;
  /** Hosts whose captures skip the approval prompt (lowercase). */
  captureAllowedHosts: string[];
  /** Open the small progress window when a browser capture starts. */
  showProgressWindow: boolean;
  /** Show the floating progress window when the main window is minimized. */
  showProgressOnMinimize: boolean;
  /** Launch Apex hidden in the tray when the user signs in. */
  launchAtStartup: boolean;
  /** Bandwidth scheduler: full speed in the off-peak window, capped outside. */
  schedulerEnabled: boolean;
  /** Off-peak window bounds, minutes since local midnight (wraps midnight). */
  offpeakStartMin: number;
  offpeakEndMin: number;
  /** Cap outside the off-peak window (KB/s); 0 disables the cap. */
  peakLimitKbps: number;
  /** Per-category overrides for auto-organize; categories without a rule
   *  keep the built-in extension table and a subfolder of their own name. */
  categoryRules: CategoryRule[];
}

export interface CategoryRule {
  category: Category;
  /** "" keeps <download folder>/<category>; relative hangs off the download
   *  folder; absolute is used as it stands. */
  folder: string;
  /** Extra file types routed here (uppercase, no dot), checked before the
   *  built-in table. */
  extensions: string[];
}

/** A browser capture awaiting the user's approval before it downloads. */
export interface PendingCapture {
  id: string;
  url: string;
  name: string;
  folder: string;
  /** Page that linked the file ("" when unknown). */
  referrer: string;
  /** Filled by a quick probe after staging; 0 while unknown. */
  sizeBytes: number;
  /** Probe hint, e.g. the link already returns 403 ("" = nothing to warn). */
  warning: string;
}

/** yt-dlp / ffmpeg availability, shown in Settings → Video Grabber. */
export interface ToolsStatus {
  ytdlpPath: string | null;
  ytdlpVersion: string | null;
  ffmpegPath: string | null;
  ffmpegVersion: string | null;
  denoPath: string | null;
  denoVersion: string | null;
}

export interface ToolsProgress {
  tool: "yt-dlp" | "ffmpeg";
  downloaded: number;
  total: number;
}

/** One pickable quality in the video grabber dialog. */
export interface VideoFormatOption {
  selector: string;
  label: string;
  ext: string;
  audioOnly: boolean;
  sizeBytes: number | null;
}

export interface PlaylistEntry {
  url: string;
  title: string;
  durationSeconds: number | null;
}

export interface SubtitleTrack {
  /** Language code as yt-dlp knows it ("en", "pt-BR"). */
  lang: string;
  label: string;
  /** Machine transcript rather than a published track. */
  auto: boolean;
}

export interface VideoProbe {
  title: string;
  uploader: string | null;
  durationSeconds: number | null;
  thumbnail: string | null;
  hasFfmpeg: boolean;
  options: VideoFormatOption[];
  /** Present when the URL is a playlist; options are generic ladders. */
  playlist: PlaylistEntry[] | null;
  /** Available subtitle tracks, published ones first. Empty for playlists. */
  subtitles: SubtitleTrack[];
}

export interface YtdlpUpdateCheck {
  current: string | null;
  latest: string | null;
  outdated: boolean;
}

export interface DiskUsage {
  usedBytes: number;
  totalBytes: number;
  label: string;
}

export interface Segment {
  start: number;
  end: number;
  downloaded: number;
}

export interface SpeedSample {
  time: number;
  speed: number;
}

export type NavItem = "dashboard" | "downloads" | "settings";
