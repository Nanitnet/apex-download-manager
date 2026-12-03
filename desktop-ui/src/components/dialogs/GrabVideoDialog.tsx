import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { AnimatePresence, motion } from "framer-motion";
import {
  Clapperboard,
  Download,
  FolderOpen,
  KeyRound,
  Link2,
  ListVideo,
  Loader2,
  Music,
  Search,
  Settings as SettingsIcon,
  X,
} from "lucide-react";
import { backend } from "@/services/backend";
import { useDownloadsStore } from "@/stores/downloadsStore";
import { cn, formatBytes } from "@/lib/utils";
import type { ToolsStatus, VideoProbe } from "@/types";
import { Checkbox } from "@/components/ui/Checkbox";

function formatDuration(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
    : `${m}:${String(sec).padStart(2, "0")}`;
}

export function GrabVideoDialog() {
  const open = useDownloadsStore((s) => s.videoDialogOpen);
  const setOpen = useDownloadsStore((s) => s.setVideoDialogOpen);
  const pendingVideoUrl = useDownloadsStore((s) => s.pendingVideoUrl);
  const pendingVideoHasCookies = useDownloadsStore(
    (s) => s.pendingVideoHasCookies
  );
  const settings = useDownloadsStore((s) => s.settings);
  const addVideo = useDownloadsStore((s) => s.addVideo);
  // "" means no subtitles, which is the default. Otherwise a yt-dlp language
  // code, prefixed "auto:" for machine transcripts.
  const [subtitleLang, setSubtitleLang] = useState("");
  const setActiveNav = useDownloadsStore((s) => s.setActiveNav);

  const [url, setUrl] = useState("");
  const [saveDir, setSaveDir] = useState("");
  const [tools, setTools] = useState<ToolsStatus | null>(null);
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<VideoProbe | null>(null);
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [updateHint, setUpdateHint] = useState(false);
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState(0);
  // Stopping a playlist mid-queue (#31): the loop checks this between items.
  const stopRef = useRef(false);
  const [stopped, setStopped] = useState<{ ids: string[]; total: number } | null>(null);
  const removeDownloads = useDownloadsStore((s) => s.removeDownloads);
  /** Playlist entries the user unticked (indices into probe.playlist). */
  const [excluded, setExcluded] = useState<Set<number>>(new Set());

  useEffect(() => {
    if (!open) return;
    setUrl("");
    setProbe(null);
    setError(null);
    setUpdateHint(false);
    setProbing(false);
    setBusy(false);
    setQueued(0);
    setStopped(null);
    setSelected(0);
    setExcluded(new Set());
    setSaveDir(settings?.downloadDir ?? "");
    backend.ytdlpStatus().then(setTools).catch(() => setTools(null));
    if (pendingVideoUrl) {
      // Handed off by the browser extension - skip straight to the probe.
      setUrl(pendingVideoUrl);
      analyze(pendingVideoUrl);
      return;
    }
    // Convenience: pre-fill from clipboard when it holds a URL.
    import("@tauri-apps/plugin-clipboard-manager")
      .then(({ readText }) => readText())
      .then((text) => {
        if (text && /^https?:\/\/\S+$/i.test(text.trim())) setUrl(text.trim());
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, settings?.downloadDir, pendingVideoUrl]);

  const ytdlpMissing = tools !== null && !tools.ytdlpPath;

  // Install yt-dlp right here instead of sending people to Settings.
  const [installing, setInstalling] = useState(false);
  const [installProgress, setInstallProgress] = useState<{ downloaded: number; total: number } | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setInstallError(null);
    let unlisten: (() => void) | undefined;
    backend
      .onToolsProgress((p) => {
        if (p.tool === "yt-dlp") setInstallProgress({ downloaded: p.downloaded, total: p.total });
      })
      .then((fn) => (unlisten = fn));
    return () => unlisten?.();
  }, [open]);

  const installYtdlp = async () => {
    setInstalling(true);
    setInstallProgress(null);
    setInstallError(null);
    // A link handed over by the extension was analyzed before yt-dlp existed;
    // that "not installed" error is stale once the install starts.
    setError(null);
    try {
      const s = await backend.installYtdlp();
      setTools(s);
      // A video handed over by the extension can be analyzed straight away.
      if (s.ytdlpPath && url.trim()) analyze(url);
    } catch (e) {
      setInstallError(String(e));
    } finally {
      setInstalling(false);
      setInstallProgress(null);
    }
  };

  const analyze = async (target?: string, withCookies = false) => {
    const u = (target ?? url).trim();
    if (!/^https?:\/\/\S+$/i.test(u)) {
      setError("Введите корректную ссылку HTTP(S) на страницу с видео");
      return;
    }
    setProbing(true);
    setError(null);
    setUpdateHint(false);
    setProbe(null);
    setExcluded(new Set());
    try {
      const p = await backend.probeVideo(u, withCookies);
      setProbe(p);
      setSelected(0);
    } catch (e) {
      setError(String(e));
      // Stale yt-dlp is the usual culprit when a site stops working.
      backend
        .ytdlpCheckUpdate()
        .then((u) => setUpdateHint(u.outdated))
        .catch(() => {});
    } finally {
      setProbing(false);
    }
  };

  // Audio-only pulls have no picture to caption, so the picker is hidden and
  // any earlier choice is ignored rather than silently applied.
  const wantsSubtitles =
    !!subtitleLang && !probe?.options[selected]?.audioOnly;

  const grab = async () => {
    if (!probe) return;
    const opt = probe.options[selected];
    if (!opt) return;
    setBusy(true);
    setError(null);
    try {
      if (probe.playlist) {
        const picked = probe.playlist.filter((_, i) => !excluded.has(i));
        const ids: string[] = [];
        stopRef.current = false;
        for (const entry of picked) {
          if (stopRef.current) break;
          setQueued(ids.length + 1);
          ids.push(
            await addVideo(
              entry.url,
              entry.title,
              opt.ext,
              opt.selector,
              saveDir || undefined,
              wantsSubtitles ? subtitleLang : undefined
            )
          );
        }
        if (stopRef.current && ids.length < picked.length) {
          // Keep what was added (some may already be downloading) and say so,
          // with an explicit way to undo it.
          setStopped({ ids, total: picked.length });
          setBusy(false);
          return;
        }
      } else {
        await addVideo(
          url.trim(),
          probe.title,
          opt.ext,
          opt.selector,
          saveDir || undefined,
          wantsSubtitles ? subtitleLang : undefined
        );
      }
      setOpen(false);
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  // Errors shaped like a sign-in wall (YouTube's "confirm you're not a bot",
  // members-only videos, plain 401/403 walls). Only then is the cookie retry
  // offered.
  const signInGated =
    !!error &&
    /sign.?in|log.?in|cookie|bot|account|private|member|401|403|unauthorized|forbidden/i.test(
      error
    );

  const pickedCount = probe?.playlist
    ? probe.playlist.length - excluded.size
    : 1;

  const browse = async () => {
    const { open: openDialog } = await import("@tauri-apps/plugin-dialog");
    const dir = await openDialog({
      directory: true,
      defaultPath: saveDir || undefined,
      title: "Выберите папку для загрузки",
    });
    if (typeof dir === "string") setSaveDir(dir);
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o) => {
        // Closing mid-queue (X, Esc, outside click) must stop the loop too,
        // or the rest of the playlist keeps being added in the background.
        if (!o && busy) stopRef.current = true;
        setOpen(o);
      }}
    >
      <AnimatePresence>
        {open && (
          <Dialog.Portal forceMount>
            <Dialog.Overlay asChild forceMount>
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="fixed inset-0 bg-black/60 backdrop-blur-sm z-40"
              />
            </Dialog.Overlay>
            <Dialog.Content asChild forceMount>
              <motion.div
                initial={{ opacity: 0, scale: 0.96, y: 10 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: 10 }}
                transition={{ duration: 0.18 }}
                className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-50 w-[520px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-48px)] overflow-y-auto rounded-xl bg-card border border-overlay/[0.08] shadow-2xl shadow-black/40 p-6"
              >
                <div className="flex items-center justify-between mb-5">
                  <Dialog.Title className="text-base font-semibold text-ink flex items-center gap-2">
                    <span className="w-7 h-7 rounded-lg bg-accent flex items-center justify-center">
                      <Clapperboard className="w-4 h-4 text-on-accent" />
                    </span>
                    Скачать видео
                  </Dialog.Title>
                  <Dialog.Close aria-label="Закрыть" className="text-ink-muted hover:text-ink transition-colors">
                    <X className="w-4 h-4" />
                  </Dialog.Close>
                </div>

                {ytdlpMissing ? (
                  <div className="rounded-lg bg-overlay/[0.04] border border-overlay/[0.08] p-4 mb-5">
                    <p className="text-sm text-ink mb-1.5 font-medium">
                      yt-dlp не установлен
                    </p>
                    <p className="text-xs text-ink-muted leading-relaxed mb-1.5">
                      Для загрузки видео и аудио с YouTube и более тысячи других сайтов используется бесплатная программа yt-dlp. Размер:{" "}
                      {navigator.userAgent.includes("Linux") ? "41" : "18"} МБ. Установить её нужно один раз.
                    </p>
                    <p className="text-xs text-ink-muted leading-relaxed mb-3">
                      Некоторые антивирусы блокируют yt-dlp. Если установка не удалась, подождите минуту и попробуйте снова или проверьте карантин антивируса.
                    </p>
                    <div className="flex items-center gap-3">
                      <button
                        onClick={installYtdlp}
                        disabled={installing}
                        className="px-3.5 py-2 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-70 text-on-accent text-xs font-semibold flex items-center gap-1.5 transition-colors"
                      >
                        {installing ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        {installing
                          ? installProgress?.total
                            ? `Установка… ${Math.round((installProgress.downloaded / installProgress.total) * 100)}%`
                            : installProgress
                              ? `Установка… ${formatBytes(installProgress.downloaded)}`
                              : "Установка…"
                          : "Установить yt-dlp"}
                      </button>
                      <button
                        onClick={() => {
                          setOpen(false);
                          setActiveNav("settings");
                        }}
                        disabled={installing}
                        className="text-xs text-ink-muted hover:text-ink flex items-center gap-1 transition-colors disabled:opacity-50"
                      >
                        <SettingsIcon className="w-3.5 h-3.5" />
                        Настройки
                      </button>
                    </div>
                    {installError && (
                      <p className="text-xs text-error-soft mt-3 break-words">{installError}</p>
                    )}
                  </div>
                ) : (
                  <>
                    <label className="block mb-4">
                      <span className="text-xs font-medium text-ink-muted mb-1.5 block">
                        Ссылка на страницу с видео
                      </span>
                      <div className="flex gap-2">
                        <div className="relative flex-1">
                          <Link2 className="absolute left-3 top-3 w-3.5 h-3.5 text-ink-muted" />
                          <input
                            autoFocus
                            value={url}
                            onChange={(e) => setUrl(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !probing) analyze();
                            }}
                            placeholder="https://www.youtube.com/watch?v=…"
                            className="w-full bg-overlay/[0.04] border border-overlay/[0.08] rounded-lg text-sm text-ink placeholder:text-ink-faint pl-9 pr-3 py-2.5 outline-none focus:border-accent/50 transition-colors"
                          />
                        </div>
                        <button
                          onClick={() => analyze()}
                          disabled={probing}
                          className="px-3.5 rounded-lg bg-overlay/[0.06] border border-overlay/[0.08] text-ink-muted hover:text-ink hover:bg-overlay/[0.1] disabled:opacity-50 text-xs font-medium flex items-center gap-1.5 transition-colors"
                        >
                          {probing ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Search className="w-3.5 h-3.5" />
                          )}
                          Проверить
                        </button>
                      </div>
                    </label>

                    {probing && (
                      <p className="text-xs text-ink-muted mb-4 flex items-center gap-2">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Получение списка форматов…
                      </p>
                    )}

                    {probe && (
                      <>
                        <div className="flex gap-3 mb-4 rounded-lg bg-overlay/[0.04] border border-overlay/[0.08] p-3">
                          {probe.thumbnail && (
                            <img
                              src={probe.thumbnail}
                              alt=""
                              className="w-24 h-14 object-cover rounded-md shrink-0"
                              onError={(e) => {
                                (e.target as HTMLImageElement).style.display = "none";
                              }}
                            />
                          )}
                          <div className="min-w-0">
                            <p className="text-sm text-ink font-medium line-clamp-2">
                              {probe.title}
                            </p>
                            <p className="text-[11px] text-ink-muted mt-0.5 flex items-center gap-1">
                              {probe.playlist && <ListVideo className="w-3 h-3" />}
                              {[
                                probe.playlist
                                  ? `Плейлист · видео: ${probe.playlist.length}`
                                  : null,
                                probe.uploader,
                                probe.durationSeconds
                                  ? formatDuration(probe.durationSeconds)
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </p>
                          </div>
                        </div>

                        {probe.playlist && (
                          <div className="mb-4">
                            <span className="text-xs font-medium text-ink-muted mb-1.5 flex items-center">
                              Видео (выбрано {pickedCount} из {probe.playlist.length})
                              <button
                                type="button"
                                onClick={() =>
                                  setExcluded(
                                    excluded.size > 0
                                      ? new Set()
                                      : new Set(probe.playlist!.map((_, i) => i))
                                  )
                                }
                                className="ml-auto text-[11px] text-ink-muted hover:text-ink transition-colors"
                              >
                                {excluded.size > 0 ? "Выбрать все" : "Снять выделение"}
                              </button>
                            </span>
                            <div className="rounded-lg border border-overlay/[0.08] divide-y divide-overlay/[0.04] overflow-y-auto max-h-44">
                              {probe.playlist.map((entry, i) => (
                                <label
                                  key={i}
                                  className="flex items-center gap-2.5 px-3 py-2 cursor-pointer hover:bg-overlay/[0.03] transition-colors"
                                >
                                  <Checkbox
                                    checked={!excluded.has(i)}
                                    onChange={(e) => {
                                      const next = new Set(excluded);
                                      if (e.target.checked) next.delete(i);
                                      else next.add(i);
                                      setExcluded(next);
                                    }}
                                    size="sm"
                                  />
                                  <span className="text-xs text-ink truncate flex-1">
                                    {entry.title}
                                  </span>
                                  {entry.durationSeconds != null && (
                                    <span className="text-[10px] text-ink-muted tabular-nums shrink-0">
                                      {formatDuration(entry.durationSeconds)}
                                    </span>
                                  )}
                                </label>
                              ))}
                            </div>
                          </div>
                        )}

                        <div className="mb-4">
                          <span className="text-xs font-medium text-ink-muted mb-1.5 block">
                            Качество
                          </span>
                          <div className="rounded-lg border border-overlay/[0.08] divide-y divide-overlay/[0.06] overflow-hidden">
                            {probe.options.map((opt, i) => (
                              <button
                                key={opt.selector + opt.label}
                                onClick={() => setSelected(i)}
                                className={cn(
                                  "w-full flex items-center gap-2.5 px-3 py-2.5 text-left transition-colors",
                                  i === selected
                                    ? "bg-accent/10"
                                    : "hover:bg-overlay/[0.03]"
                                )}
                              >
                                <span
                                  className={cn(
                                    "w-3.5 h-3.5 rounded-full border-2 shrink-0",
                                    i === selected
                                      ? "border-accent bg-accent"
                                      : "border-ink-muted/50"
                                  )}
                                />
                                {opt.audioOnly ? (
                                  <Music className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                                ) : (
                                  <Clapperboard className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                                )}
                                <span className="text-sm text-ink font-medium">
                                  {opt.label}
                                </span>
                                <span className="text-[10px] text-ink-muted uppercase border border-overlay/[0.1] rounded px-1 py-px">
                                  {opt.ext}
                                </span>
                                <span className="text-xs text-ink-muted ml-auto tabular-nums">
                                  {opt.sizeBytes ? `≈ ${formatBytes(opt.sizeBytes)}` : ""}
                                </span>
                              </button>
                            ))}
                          </div>
                          {!probe.hasFfmpeg && (
                            <p className="text-[10px] text-warning/90 mt-1.5 leading-relaxed">
                              Без FFmpeg доступны только форматы, в которых звук и видео уже объединены. Установите FFmpeg в разделе «Настройки → Видео», чтобы скачать видео в более высоком разрешении.
                            </p>
                          )}
                          {tools && !tools.denoPath && /youtube\.com|youtu\.be/i.test(url) && (
                            <p className="text-[10px] text-warning/90 mt-1.5 leading-relaxed">
                              Без Deno на YouTube может быть меньше вариантов качества. Установите его в разделе «Настройки → Видео».
                            </p>
                          )}
                        </div>

                        {probe.subtitles.length > 0 &&
                          !probe.options[selected]?.audioOnly && (
                            <label className="block mb-4">
                              <span className="text-xs font-medium text-ink-muted mb-1.5 block">
                                Субтитры
                              </span>
                              <select
                                value={subtitleLang}
                                onChange={(e) => setSubtitleLang(e.target.value)}
                                className="w-full bg-raised text-ink border border-overlay/[0.08] rounded-lg text-sm px-3 py-2.5 outline-none focus:border-accent/50 transition-colors"
                              >
                                <option value="" className="bg-raised text-ink">
                                  Без субтитров
                                </option>
                                {probe.subtitles.map((t) => (
                                  <option
                                    key={(t.auto ? "auto:" : "") + t.lang}
                                    value={(t.auto ? "auto:" : "") + t.lang}
                                    className="bg-raised text-ink"
                                  >
                                    {t.label}
                                    {t.auto ? " (автоматические)" : ""}
                                  </option>
                                ))}
                              </select>
                              {subtitleLang !== "" && (
                                <p className="text-[10px] text-ink-faint mt-1.5 leading-relaxed">
                                  {probe.hasFfmpeg
                                    ? "Сохраняются в файле .srt рядом с видео и встраиваются в видео."
                                    : "Сохраняются в отдельном файле рядом с видео. Для встраивания в видео установите FFmpeg в разделе «Настройки → Видео»."}
                                </p>
                              )}
                            </label>
                          )}

                        <label className="block mb-5">
                          <span className="text-xs font-medium text-ink-muted mb-1.5 block">
                            Сохранить в
                          </span>
                          <div className="flex gap-2">
                            <input
                              value={saveDir}
                              onChange={(e) => setSaveDir(e.target.value)}
                              className="flex-1 bg-overlay/[0.04] border border-overlay/[0.08] rounded-lg text-sm text-ink px-3 py-2.5 outline-none focus:border-accent/50 transition-colors"
                            />
                            <button
                              onClick={browse}
                              className="px-3 rounded-lg bg-overlay/[0.06] border border-overlay/[0.08] text-ink-muted hover:text-ink hover:bg-overlay/[0.1] transition-colors"
                              title="Обзор…"
                            >
                              <FolderOpen className="w-4 h-4" />
                            </button>
                          </div>
                        </label>
                      </>
                    )}
                  </>
                )}

                {error && (
                  <p className="text-xs text-error-soft mb-4 break-all">{error}</p>
                )}
                {signInGated && pendingVideoHasCookies && (
                  <div className="rounded-lg bg-overlay/[0.04] border border-overlay/[0.08] p-3 mb-4">
                    <button
                      onClick={() => analyze(undefined, true)}
                      disabled={probing}
                      className="px-3.5 py-2 rounded-lg bg-overlay/[0.06] border border-overlay/[0.08] text-ink hover:bg-overlay/[0.1] disabled:opacity-50 text-xs font-medium flex items-center gap-1.5 transition-colors"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      Повторить с авторизацией из браузера
                    </button>
                    <p className="text-[10px] text-ink-muted mt-2 leading-relaxed">
                      В запрос будут добавлены файлы cookie этого сайта из браузера. Они хранятся на вашем компьютере и используются только для этой загрузки. Иногда после этого приходится снова входить в YouTube.
                    </p>
                  </div>
                )}
                {updateHint && (
                  <p className="text-[11px] text-warning mb-4">
                    Доступно обновление yt-dlp. Оно помогает при изменениях на сайтах. Откройте «Настройки → Видео → Обновить».
                  </p>
                )}

                {stopped && (
                  <div className="rounded-lg bg-overlay/[0.04] border border-overlay/[0.08] p-4 mb-4">
                    <p className="text-sm text-ink mb-1">
                      Добавлено {stopped.ids.length} из {stopped.total}. Добавление остановлено.
                    </p>
                    <p className="text-xs text-ink-muted leading-relaxed mb-3">
                      {stopped.ids.length === 0
                        ? "Видео не добавлены."
                        : "Добавленные видео останутся в списке. Их можно удалить вместе со скачанными файлами."}
                    </p>
                    <div className="flex gap-2">
                      <button
                        onClick={() => setOpen(false)}
                        className="px-3.5 py-2 rounded-lg bg-overlay/[0.06] border border-overlay/[0.08] text-xs text-ink hover:bg-overlay/[0.1] transition-colors"
                      >
                        {stopped.ids.length === 0 ? "Закрыть" : "Оставить"}
                      </button>
                      {stopped.ids.length > 0 && (
                        <button
                          onClick={async () => {
                            // Also deletes their partial files: these were
                            // just started and the point is to undo them.
                            await removeDownloads(stopped.ids, true);
                            setOpen(false);
                          }}
                          className="px-3.5 py-2 rounded-lg text-xs text-error-soft hover:bg-overlay/[0.06] transition-colors"
                        >
                          Удалить добавленные
                        </button>
                      )}
                    </div>
                  </div>
                )}

                <div className={stopped ? "hidden" : "flex justify-end gap-2"}>
                  {busy && probe?.playlist ? (
                    <button
                      onClick={() => {
                        stopRef.current = true;
                      }}
                      className="px-4 py-2 rounded-lg text-sm font-medium text-ink-muted hover:text-ink hover:bg-overlay/[0.06] transition-colors"
                    >
                      Остановить
                    </button>
                  ) : (
                    <Dialog.Close asChild>
                      <button className="px-4 py-2 rounded-lg text-sm font-medium text-ink-muted hover:text-ink hover:bg-overlay/[0.06] transition-colors">
                        Отмена
                      </button>
                    </Dialog.Close>
                  )}
                  {probe && (
                    <button
                      disabled={busy || pickedCount === 0}
                      onClick={grab}
                      className="px-5 py-2 rounded-lg bg-accent hover:bg-accent-hover text-on-accent text-sm font-semibold disabled:opacity-60 flex items-center gap-2 transition-colors"
                    >
                      {busy ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                      {busy
                        ? probe.playlist
                          ? `Добавление в очередь ${queued}/${pickedCount}…`
                          : "Запуск…"
                        : probe.playlist && pickedCount > 1
                        ? `Скачать выбранное (${pickedCount})`
                        : "Скачать"}
                    </button>
                  )}
                </div>
              </motion.div>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  );
}
