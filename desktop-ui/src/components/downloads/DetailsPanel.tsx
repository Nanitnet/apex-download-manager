import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Copy, FolderOpen, Link2, ShieldAlert, X } from "lucide-react";
import { useDownloadsStore } from "@/stores/downloadsStore";
import { formatBytes, formatETA, formatSpeed, looksLikeExpiredLink } from "@/lib/utils";
import { StatusBadge } from "./StatusBadge";
import { ConnectionList, SegmentMap } from "./SegmentMap";
import type { DownloadStatus, Segment } from "@/types";

export function DetailsPanel() {
  const detailsId = useDownloadsStore((s) => s.detailsId);
  const setDetailsId = useDownloadsStore((s) => s.setDetailsId);
  const download = useDownloadsStore((s) =>
    s.downloads.find((d) => d.id === s.detailsId)
  );
  const showInFolder = useDownloadsStore((s) => s.showInFolder);
  const copyUrls = useDownloadsStore((s) => s.copyUrls);
  const editDownloadUrl = useDownloadsStore((s) => s.editDownloadUrl);
  const pauseDownload = useDownloadsStore((s) => s.pauseDownload);

  // A dead link is noticed while Apex is still retrying it (status stays
  // "downloading" for minutes). The address can only change once it has
  // stopped, so pause first and open the field when the pause lands.
  const refreshExpired = async (id: string, status: DownloadStatus) => {
    if (status === "downloading") {
      await pauseDownload(id);
      for (let i = 0; i < 30; i++) {
        const cur = useDownloadsStore.getState().downloads.find((d) => d.id === id);
        if (!cur || cur.status !== "downloading") break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    editDownloadUrl(id);
  };

  // Live layout rides along on every download:changed event.
  const segments: Segment[] = download?.segmentStates ?? [];

  // Close if the download was removed.
  useEffect(() => {
    if (detailsId && !download) setDetailsId(null);
  }, [detailsId, download, setDetailsId]);

  return (
    <AnimatePresence>
      {download && (
        <motion.aside
          initial={{ opacity: 0, x: 16 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: 16 }}
          transition={{ duration: 0.15, ease: "easeOut" }}
          className="w-80 shrink-0 border-l border-overlay/[0.06] bg-surface flex flex-col overflow-hidden"
        >
          <div className="flex items-center justify-between px-4 py-3 border-b border-overlay/[0.06] shrink-0">
            <h2 className="text-sm font-semibold text-ink">Свойства</h2>
            <button
              onClick={() => setDetailsId(null)}
              className="text-ink-muted hover:text-ink transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-4">
            <div>
              <p className="text-sm text-ink font-medium break-all">{download.name}</p>
              <div className="mt-1.5">
                <StatusBadge status={download.status} id={download.id} />
              </div>
              {download.error && (
                <p className="text-xs text-error-soft mt-2 break-all">{download.error}</p>
              )}
              {(download.status === "failed" || download.status === "downloading") &&
                looksLikeExpiredLink(download.error) && (
                <button
                  onClick={() => refreshExpired(download.id, download.status)}
                  className="mt-2 text-[11px] px-2 py-1 rounded-md bg-accent/15 text-accent-ink hover:bg-accent/25 transition-colors flex items-center gap-1.5"
                >
                  <Link2 className="w-3 h-3" />
                  Срок действия ссылки истёк? Вставьте новую
                </button>
              )}
            </div>

            {/* The engine at work, near the top where it's seen: the whole
                file as one track, then each connection's own range. */}
            {segments.length > 1 && (
              <section className="rounded-lg bg-overlay/[0.02] border border-overlay/[0.05] p-3">
                <div className="flex items-baseline justify-between mb-2">
                  <span className="text-[11px] font-medium text-ink">Соединения</span>
                  <span className="text-[10px] text-ink-faint tabular-nums">
                    {
                      segments.filter((s) => s.downloaded < s.end - s.start + 1)
                        .length
                    }{" "}
                    из {segments.length} активны
                  </span>
                </div>
                <SegmentMap segments={segments} className="h-3 mb-3" />
                <ConnectionList
                  segments={segments}
                  running={download.status === "downloading"}
                />
                <div className="flex items-center gap-3 mt-2.5 text-[10px] text-ink-faint">
                  <span className="flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-accent" /> downloading
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-success/70" /> done
                  </span>
                </div>
                <p className="text-[10px] text-ink-faint mt-1.5 leading-relaxed">
                  Освободившееся соединение берёт половину самой большой оставшейся части, ускоряя завершение загрузки.
                </p>
              </section>
            )}

            <Row label="Размер">
              {download.sizeBytes > 0 ? formatBytes(download.sizeBytes) : "Неизвестен"}
            </Row>
            <Row label="Загружено">
              {formatBytes(download.downloadedBytes)}
              {download.sizeBytes > 0 && ` (${Math.round(download.progress)}%)`}
            </Row>
            {download.status === "downloading" && (
              <>
                <Row label="Скорость">{formatSpeed(download.speedBytesPerSec)}</Row>
                <Row label="Осталось">{formatETA(download.etaSeconds)}</Row>
              </>
            )}
            <Row label="Соединения">
              {download.segments} {download.supportsRanges ? "(можно возобновить)" : "(без возобновления)"}
            </Row>
            <SpeedLimitRow id={download.id} limit={download.speedLimitKbps} />
            <Row label="Добавлено">{download.createdAt.toLocaleString("ru-RU")}</Row>

            <UrlBlock
              id={download.id}
              url={download.url}
              status={download.status}
              onCopy={() => copyUrls([download.id])}
            />

            <div>
              <div className="flex items-center justify-between mb-1">
                <span className="text-[11px] text-ink-muted">Папка</span>
                <button
                  onClick={() => showInFolder(download.id)}
                  className="text-ink-muted hover:text-ink transition-colors"
                  title="Показать в папке"
                >
                  <FolderOpen className="w-3 h-3" />
                </button>
              </div>
              <p className="text-[11px] text-ink-mid break-all font-mono leading-relaxed select-text">
                {download.savePath}
              </p>
            </div>

          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}

/** The address, with a way to replace it. Signed CDN links expire while a
 *  download sits paused; pasting a fresh one keeps the bytes already on disk
 *  instead of starting the file over. */
function UrlBlock({
  id,
  url,
  status,
  onCopy,
}: {
  id: string;
  url: string;
  status: DownloadStatus;
  onCopy: () => void;
}) {
  const setDownloadUrl = useDownloadsStore((s) => s.setDownloadUrl);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(url);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // A finished file has nothing left to fetch, and a running one would have
  // to be torn down mid-flight - the engine rejects both.
  const canEdit =
    status !== "completed" &&
    status !== "downloading" &&
    status !== "pausing" &&
    status !== "merging";

  // Switching downloads (or the backend confirming a change) resets the field.
  useEffect(() => {
    setEditing(false);
    setValue(url);
    setError(null);
  }, [id, url]);

  // "Refresh Address…" from the row menu, or the expired-link hint above.
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const urlEditId = useDownloadsStore((s) => s.urlEditId);
  const editDownloadUrl = useDownloadsStore((s) => s.editDownloadUrl);
  useEffect(() => {
    if (urlEditId !== id) return;
    if (canEdit) setEditing(true);
    // The row menu is still closing and takes focus with it; grab it after.
    // (Clearing the request here, not before, keeps this effect from
    // re-running and cancelling the timer.)
    const t = setTimeout(() => {
      // select() too: focus() on an already-focused field fires no focus
      // event, so onFocus wouldn't select the old address for a paste.
      fieldRef.current?.focus();
      fieldRef.current?.select();
      editDownloadUrl(null);
    }, 0);
    return () => clearTimeout(t);
  }, [urlEditId, id, canEdit, editDownloadUrl]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await setDownloadUrl(id, value);
      setEditing(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-[11px] text-ink-muted">URL</span>
        <span className="flex items-center gap-2">
          {canEdit && !editing && (
            <button
              onClick={() => setEditing(true)}
              className="text-ink-muted hover:text-ink transition-colors"
              title="Заменить ссылку с истёкшим сроком действия"
            >
              <Link2 className="w-3 h-3" />
            </button>
          )}
          <button
            onClick={onCopy}
            className="text-ink-muted hover:text-ink transition-colors"
            title="Копировать ссылку"
          >
            <Copy className="w-3 h-3" />
          </button>
        </span>
      </div>

      {editing ? (
        <>
          <textarea
            ref={fieldRef}
            value={value}
            autoFocus
            // Old address selected, so a paste replaces it in one go.
            onFocus={(e) => e.currentTarget.select()}
            rows={3}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!busy) submit();
              } else if (e.key === "Escape") {
                setEditing(false);
                setValue(url);
                setError(null);
              }
            }}
            className="w-full bg-overlay/[0.04] border border-overlay/[0.08] rounded-md text-[11px] text-ink font-mono break-all px-2 py-1.5 outline-none focus:border-accent/50 transition-colors resize-none leading-relaxed"
          />
          <p className="text-[10px] text-ink-faint mt-1 leading-relaxed">
            Загрузка продолжится с сохранённого места. Если по новой ссылке доступен другой файл, он начнёт загружаться с нуля.
          </p>
          {error && (
            <p className="text-[11px] text-error-soft mt-1 break-all">{error}</p>
          )}
          <div className="flex gap-2 mt-2">
            <button
              onClick={submit}
              disabled={busy || !value.trim() || value.trim() === url}
              className="text-[11px] px-2 py-1 rounded-md bg-accent/15 text-accent-ink hover:bg-accent/25 disabled:opacity-40 disabled:hover:bg-accent/15 transition-colors"
            >
              {busy ? "Обновление…" : "Обновить и продолжить"}
            </button>
            <button
              onClick={() => {
                setEditing(false);
                setValue(url);
                setError(null);
              }}
              className="text-[11px] px-2 py-1 rounded-md text-ink-muted hover:text-ink transition-colors"
            >
              Отмена
            </button>
          </div>
        </>
      ) : (
        <p className="text-[11px] text-ink-mid break-all font-mono leading-relaxed select-text">
          {url}
        </p>
      )}

      {url.startsWith("http://") && !editing && (
        <p className="flex items-center gap-1 mt-1 text-[11px] text-warning">
          <ShieldAlert className="w-3 h-3 shrink-0" />
          Загрузка идёт по HTTP без шифрования
        </p>
      )}
    </div>
  );
}

/** Editable per-download cap (KB/s). Applies live to a running download. */
function SpeedLimitRow({ id, limit }: { id: string; limit: number }) {
  const setDownloadSpeedLimit = useDownloadsStore((s) => s.setDownloadSpeedLimit);
  const [value, setValue] = useState(limit === 0 ? "" : String(limit));

  // Re-sync when the panel switches downloads or the backend confirms a change.
  useEffect(() => {
    setValue(limit === 0 ? "" : String(limit));
  }, [id, limit]);

  const apply = () => {
    const kbps = Math.max(0, parseInt(value, 10) || 0);
    if (kbps !== limit) setDownloadSpeedLimit(id, kbps);
  };

  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-[11px] text-ink-muted shrink-0">Ограничение скорости</span>
      <span className="flex items-center gap-1.5">
        <input
          value={value}
          onChange={(e) => setValue(e.target.value.replace(/[^0-9]/g, ""))}
          onBlur={apply}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          placeholder="без ограничений"
          className="w-20 bg-overlay/[0.04] border border-overlay/[0.08] rounded-md text-xs text-ink text-right px-2 py-1 outline-none focus:border-accent/50 transition-colors tabular-nums placeholder:text-ink-faint"
        />
        <span className="text-[10px] text-ink-muted">КБ/с</span>
      </span>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-[11px] text-ink-muted shrink-0">{label}</span>
      <span className="text-xs text-ink-mid text-right tabular-nums">{children}</span>
    </div>
  );
}
