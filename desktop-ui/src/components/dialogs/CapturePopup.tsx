import { useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  AlertTriangle,
  Archive,
  Ban,
  Clapperboard,
  Download,
  File,
  FileText,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Link2,
  Music,
  Package,
  X,
} from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { backend } from "@/services/backend";
import { categoryForType, formatBytes } from "@/lib/utils";
import type { PendingCapture } from "@/types";
import { LogoBadge } from "@/components/ui/LogoMark";
import { Checkbox } from "@/components/ui/Checkbox";

const appWindow = getCurrentWindow();

const categoryIcons: Record<string, React.ElementType> = {
  Video: Clapperboard,
  Music: Music,
  Programs: Package,
  Archives: Archive,
  Documents: FileText,
  Images: ImageIcon,
  Other: File,
};

/** Hostname of a URL, or the raw string when it doesn't parse. No port -
 * the Rust allow-list check compares bare hostnames (`host_str()`). */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * Standalone always-on-top approval prompt (its own OS window, IDM-style).
 * Runs as a second React root in the "capture" window. It owns its own small
 * queue of pending captures and shows/hides the window as that queue fills and
 * empties. Nothing downloads until the user clicks Download.
 */
export function CapturePopup() {
  const [queue, setQueue] = useState<PendingCapture[]>([]);
  const [fileName, setFileName] = useState("");
  const [saveDir, setSaveDir] = useState("");
  const [alwaysAllow, setAlwaysAllow] = useState(false);
  const [freeBytes, setFreeBytes] = useState<number | null>(null);
  const currentId = useRef<string | null>(null);

  // Load anything already staged (the event may have fired before we mounted),
  // then keep listening for more, plus probe refinements to entries we hold.
  useEffect(() => {
    let unlistenPending: (() => void) | undefined;
    let unlistenUpdated: (() => void) | undefined;
    backend
      .listPendingCaptures()
      .then((initial) => setQueue(initial))
      .catch(() => {});
    backend
      .onCapturePending((c) =>
        setQueue((q) => (q.some((p) => p.id === c.id) ? q : [...q, c]))
      )
      .then((fn) => (unlistenPending = fn));
    backend
      .onCaptureUpdated((c) =>
        setQueue((q) => q.map((p) => (p.id === c.id ? c : p)))
      )
      .then((fn) => (unlistenUpdated = fn));
    return () => {
      unlistenPending?.();
      unlistenUpdated?.();
    };
  }, []);

  const current = queue[0] ?? null;

  // Visibility is driven from Rust (which shows/raises the window on each new
  // capture - a JS show() during the webview's initial load doesn't stick).
  // Here we only need to hide the window once the queue drains, in resolve().

  // Re-seed the editable fields when a new capture reaches the front, and
  // again when the probe refines the front entry's name/folder - but never
  // over a value the user has already edited.
  const seeded = useRef({ name: "", folder: "" });
  useEffect(() => {
    if (!current) return;
    if (current.id !== currentId.current) {
      currentId.current = current.id;
      seeded.current = { name: current.name, folder: current.folder };
      setFileName(current.name);
      setSaveDir(current.folder);
      setAlwaysAllow(false);
      return;
    }
    if (current.name !== seeded.current.name) {
      setFileName((f) => (f === seeded.current.name ? current.name : f));
      seeded.current.name = current.name;
    }
    if (current.folder !== seeded.current.folder) {
      setSaveDir((d) => (d === seeded.current.folder ? current.folder : d));
      seeded.current.folder = current.folder;
    }
  }, [current]);

  const resolve = (approved: boolean) => {
    if (!current) return;
    const { id, url } = current;
    if (approved && alwaysAllow) {
      backend.allowCaptureHost(hostOf(url)).catch(() => {});
    }
    const wasLast = queue.length <= 1;
    setQueue((q) => q.filter((p) => p.id !== id));
    backend
      .resolveCapture(id, approved, saveDir || undefined, fileName || undefined)
      .catch(() => {});
    if (wasLast) appWindow.hide(); // nothing left to approve
  };

  // One click to clear a backlog (e.g. a page that auto-retried a download
  // while nobody was watching) instead of blocking entries one by one.
  const blockAll = () => {
    const ids = queue.map((p) => p.id);
    setQueue([]);
    appWindow.hide();
    for (const id of ids) {
      backend.resolveCapture(id, false).catch(() => {});
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") resolve(false);
      else if (e.key === "Enter") resolve(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Free space at the chosen location, to warn before approving a file that
  // won't fit. Debounced - saveDir changes on every keystroke.
  useEffect(() => {
    setFreeBytes(null);
    if (!saveDir.trim()) return;
    const t = setTimeout(() => {
      backend
        .diskFree(saveDir)
        .then(setFreeBytes)
        .catch(() => setFreeBytes(null));
    }, 300);
    return () => clearTimeout(t);
  }, [saveDir]);

  // The window is created at a fixed size, but content height varies (dup /
  // disk-space warnings, referrer row, long names). No scrollbars by design,
  // so grow/shrink the OS window to fit after every render.
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const h = bodyRef.current?.offsetHeight ?? 0;
      if (h > 0) {
        // The measured body holds the header and its own padding.
        const total = Math.min(Math.max(h, 240), 800);
        appWindow.setSize(new LogicalSize(440, total)).catch(() => {});
      }
    });
    return () => cancelAnimationFrame(raf);
  });

  const host = current ? hostOf(current.url) : "";
  const ext = fileName.includes(".")
    ? (fileName.split(".").pop() ?? "").toUpperCase().slice(0, 5)
    : "";
  const CategoryIcon = categoryIcons[categoryForType(ext)] ?? File;
  const notEnoughSpace =
    current !== null &&
    current.sizeBytes > 0 &&
    freeBytes !== null &&
    current.sizeBytes > freeBytes;

  const showPage = !!current?.referrer && hostOf(current.referrer) !== host;

  return (
    <div className="h-screen w-screen bg-card overflow-hidden select-none">
      {/* overflow-y-auto is the last-resort safety net: the window normally
          auto-sizes to fit, so the scrollbar only appears if that fails. */}
      <div className="h-full overflow-y-auto overflow-x-hidden">
        {current && (
          // Keyed, enter-only fade: AnimatePresence mode="wait" can wedge under
          // React 19 StrictMode and leave the next capture unmounted.
          <motion.div
            ref={bodyRef}
            key={current.id}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.14, ease: "easeOut" }}
            className="relative bg-gradient-to-b from-overlay/[0.025] to-transparent p-4"
          >
            {/* Drag by the header strip (no OS chrome); its buttons still click. */}
            <div data-tauri-drag-region className="absolute inset-x-0 top-0 h-12" />

            <div className="relative flex items-center gap-2.5">
              <LogoBadge className="w-[26px] h-[26px] shrink-0 pointer-events-none" />
              <h1 className="flex-1 text-sm font-medium text-ink pointer-events-none">
                Разрешить загрузку?
              </h1>
              {queue.length > 1 && (
                <span className="text-[11.5px] text-ink-muted tabular-nums pointer-events-none">
                  1 из {queue.length}
                </span>
              )}
              <button
                onClick={() => resolve(false)}
                className="text-ink-muted hover:text-ink transition-colors"
                title="Заблокировать"
                aria-label="Заблокировать"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* The file, then where it comes from: one grouped list. */}
            <div className="mt-3.5 rounded-xl bg-overlay/[0.04] border border-overlay/[0.08] overflow-hidden">
              <div className="flex items-center gap-3 px-3 py-2.5">
                <CategoryIcon className="w-4 h-4 text-ink-muted shrink-0" />
                <span className="flex-1 min-w-0">
                  <span className="block text-[13px] text-ink font-medium truncate" title={fileName}>
                    {fileName || "Файл без имени"}
                  </span>
                  <span className="block text-[11px] text-ink-muted tabular-nums mt-0.5">
                    {ext ? `${ext} · ` : ""}
                    {current.sizeBytes > 0 ? formatBytes(current.sizeBytes) : "Размер неизвестен"}
                  </span>
                </span>
              </div>
              <div className="relative flex items-center gap-3 px-3 py-2.5">
                <span aria-hidden className="absolute top-0 left-[40px] right-0 h-px bg-overlay/[0.07]" />
                <Globe className="w-4 h-4 text-ink-muted shrink-0" />
                <span className="flex-1 min-w-0">
                  <span className="block text-[13px] text-ink truncate" title={host}>
                    {host}
                  </span>
                  <span className="block text-[11px] text-ink-muted truncate mt-0.5" title={current.url}>
                    {current.url}
                  </span>
                  {current.url.startsWith("http://") && (
                    <span className="block text-[11px] text-warning mt-0.5">
                      Соединение без шифрования (HTTP)
                    </span>
                  )}
                </span>
              </div>
              {showPage && (
                <div className="relative flex items-center gap-3 px-3 py-2.5">
                  <span aria-hidden className="absolute top-0 left-[40px] right-0 h-px bg-overlay/[0.07]" />
                  <Link2 className="w-4 h-4 text-ink-muted shrink-0" />
                  <span className="flex-1 min-w-0 text-[11px] text-ink-muted truncate" title={current.referrer}>
                    Со страницы <span className="text-ink-mid">{hostOf(current.referrer!)}</span>
                  </span>
                </div>
              )}
            </div>

            <div className="mt-3">
              {current.warning && (
                <p className="flex items-start gap-1.5 text-[11px] text-warning mb-3">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
                  <span>{current.warning}</span>
                </p>
              )}
              {notEnoughSpace && freeBytes !== null && (
                <p className="flex items-start gap-1.5 text-[11px] text-error-soft mb-3">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
                  <span>
                    Недостаточно места. Доступно {formatBytes(freeBytes)}.
                  </span>
                </p>
              )}

              <label className="block mb-2.5">
                <span className="text-[11px] font-medium text-ink-muted mb-1 block">
                  Имя файла
                </span>
                <input
                  value={fileName}
                  onChange={(e) => setFileName(e.target.value)}
                  className="w-full bg-overlay/[0.04] border border-overlay/[0.08] rounded-lg text-[13px] text-ink px-2.5 py-2 outline-none focus:border-accent/50 transition-colors"
                />
              </label>

              <label className="block mb-4">
                <span className="text-[11px] font-medium text-ink-muted mb-1 block">
                  Сохранить в
                </span>
                <div className="flex gap-1.5">
                  <input
                    value={saveDir}
                    onChange={(e) => setSaveDir(e.target.value)}
                    className="flex-1 min-w-0 bg-overlay/[0.04] border border-overlay/[0.08] rounded-lg text-[13px] text-ink px-2.5 py-2 outline-none focus:border-accent/50 transition-colors"
                  />
                  <button
                    onClick={async () => {
                      const { open } = await import("@tauri-apps/plugin-dialog");
                      const dir = await open({
                        directory: true,
                        defaultPath: saveDir || undefined,
                        title: "Выберите папку для загрузки",
                      });
                      if (typeof dir === "string") setSaveDir(dir);
                    }}
                    className="px-2.5 rounded-lg bg-overlay/[0.06] border border-overlay/[0.08] text-ink-muted hover:text-ink hover:bg-overlay/[0.1] transition-colors shrink-0"
                    title="Обзор…"
                  >
                    <FolderOpen className="w-4 h-4" />
                  </button>
                </div>
              </label>

              <label className="flex items-center gap-2 mb-3 cursor-pointer select-none">
                <Checkbox
                  checked={alwaysAllow}
                  onChange={(e) => setAlwaysAllow(e.target.checked)}
                  size="sm"
                />
                <span className="text-[11px] text-ink-mid truncate" title={host}>
                  Всегда разрешать загрузки с {host}
                </span>
              </label>

              <div className="flex justify-end gap-2">
                {queue.length > 1 && (
                  <button
                    onClick={blockAll}
                    className="mr-auto px-3 py-2 rounded-lg text-[12px] font-medium text-ink-muted hover:text-error-soft hover:bg-error-soft/10 transition-colors"
                  >
                    Заблокировать все {queue.length}
                  </button>
                )}
                <button
                  onClick={() => resolve(false)}
                  className="px-3.5 py-2 rounded-lg text-[13px] font-medium text-error-soft hover:bg-error-soft/10 transition-colors flex items-center gap-1.5"
                >
                  <Ban className="w-3.5 h-3.5" />
                  Заблокировать
                </button>
                {/* No autoFocus: focusing the bottom button scroll-clips the
                    header whenever content momentarily overflows the window
                    (Enter approves via the window keydown handler anyway). */}
                <button
                  onClick={() => resolve(true)}
                  className="px-4 py-2 rounded-lg bg-accent hover:bg-accent-hover text-on-accent text-[13px] font-semibold flex items-center gap-2 transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  Скачать
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </div>
    </div>
  );
}
