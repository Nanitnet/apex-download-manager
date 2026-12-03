import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Clapperboard,
  Command,
  ListOrdered,
  Pause,
  PauseCircle,
  Play,
  PlayCircle,
  Plus,
  Power,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useDownloadsStore } from "@/stores/downloadsStore";
import type { QueueDoneAction } from "@/types";

export function Toolbar() {
  const {
    selectedIds,
    downloads,
    searchQuery,
    setSearchQuery,
    pauseDownload,
    resumeDownload,
    pauseAll,
    resumeAll,
    setAddDialogOpen,
    setVideoDialogOpen,
    setDeleteDialogOpen,
    settings,
    saveSettings,
    setLastError,
  } = useDownloadsStore();

  const selected = [...selectedIds];
  const hasSelection = selected.length > 0;
  const anyRunning = downloads.some(
    (d) => d.status === "downloading" || d.status === "queued"
  );
  const anyResumable = downloads.some(
    (d) => d.status === "paused" || d.status === "failed"
  );

  const inputRef = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.code === "KeyF") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    const onFocusRequest = () => {
      inputRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("apex:focus-search", onFocusRequest);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("apex:focus-search", onFocusRequest);
    };
  }, []);

  return (
    <div className="@container/toolbar flex items-center gap-1 px-3 py-1.5 bg-surface border-b border-overlay/[0.06] shrink-0">
      <button
        onClick={() => setAddDialogOpen(true)}
        title="Добавить ссылку"
        aria-label="Добавить ссылку"
        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-semibold bg-accent hover:bg-accent-hover text-on-accent transition-colors whitespace-nowrap"
      >
        <Plus className="w-3.5 h-3.5" />
        <span className="hidden @6xl/toolbar:inline">Добавить ссылку</span>
      </button>

      <button
        onClick={() => setVideoDialogOpen(true)}
        title="Скачать видео или аудио с YouTube и других сайтов"
        aria-label="Скачать видео"
        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-semibold bg-overlay/[0.06] border border-overlay/[0.08] hover:bg-overlay/[0.1] text-ink transition-colors ml-1 whitespace-nowrap"
      >
        <Clapperboard className="w-3.5 h-3.5" />
        <span className="hidden @6xl/toolbar:inline">Скачать видео</span>
      </button>

      <div className="w-px h-4 bg-overlay/[0.08] mx-1.5" />

      <GhostButton
        icon={Play}
        label="Возобновить"
        disabled={!hasSelection}
        onClick={() => selected.forEach(resumeDownload)}
      />
      <GhostButton
        icon={Pause}
        label="Приостановить"
        disabled={!hasSelection}
        onClick={() => selected.forEach(pauseDownload)}
      />
      <GhostButton
        icon={Trash2}
        label="Удалить"
        danger
        disabled={!hasSelection}
        onClick={() => setDeleteDialogOpen(true)}
      />

      <div className="w-px h-4 bg-overlay/[0.08] mx-1.5" />

      {anyRunning ? (
        <GhostButton icon={PauseCircle} label="Приостановить все" onClick={pauseAll} />
      ) : (
        <GhostButton
          icon={PlayCircle}
          label="Возобновить все"
          disabled={!anyResumable}
          onClick={resumeAll}
        />
      )}

      {settings && (
        <>
          <div className="w-px h-4 bg-overlay/[0.08] mx-1.5" />

          {/* Queue: how many run at once; the rest wait their turn */}
          <QueueSelect
            icon={ListOrdered}
            title="Количество одновременных загрузок. Остальные ждут в очереди"
            value={String(settings.maxConcurrent)}
            onChange={(v) =>
              saveSettings({ ...settings, maxConcurrent: Number(v) }).catch((e) =>
                setLastError(String(e))
              )
            }
            options={Array.from({ length: 10 }, (_, i) => ({
              value: String(i + 1),
              label: i === 0 ? "По одной" : `Одновременно: ${i + 1}`,
            }))}
          />

          {/* Post-queue power action, with a cancellable countdown */}
          <QueueSelect
            icon={Power}
            title="Действие после последней загрузки. Можно отменить в течение 30 секунд"
            active={settings.queueDoneAction !== "none"}
            value={settings.queueDoneAction}
            onChange={(v) =>
              saveSettings({
                ...settings,
                queueDoneAction: v as QueueDoneAction,
              }).catch((e) => setLastError(String(e)))
            }
            options={[
              { value: "none", label: "После загрузки: ничего" },
              { value: "sleep", label: "После загрузки: спящий режим" },
              { value: "hibernate", label: "После загрузки: гибернация" },
              { value: "shutdown", label: "После загрузки: выключить компьютер" },
            ]}
          />
        </>
      )}

      <div className="flex-1" />

      {/* Where Ctrl+K is discovered: a click opens the palette too. */}
      <button
        onClick={() => window.dispatchEvent(new Event("apex:open-palette"))}
        title="Палитра для поиска команд, загрузок и настроек (Ctrl+K)"
        aria-label="Открыть палитру команд"
        className="flex items-center gap-1.5 mr-2 px-2 py-1.5 rounded-md text-[11px] text-ink-muted hover:text-ink hover:bg-overlay/[0.05] transition-colors shrink-0"
      >
        <Command className="w-3.5 h-3.5" />
        <span className="hidden @6xl/toolbar:inline">Команды</span>
        <kbd className="text-[10px] text-ink-faint border border-overlay/[0.08] rounded px-1 font-sans">
          Ctrl K
        </kbd>
      </button>

      {/* Search - scoped to this list */}
      <div
        className={cn(
          "relative flex items-center w-52 rounded-md border bg-overlay/[0.04] transition-colors",
          focused ? "border-accent/50" : "border-overlay/[0.08]"
        )}
      >
        <Search className="absolute left-2.5 w-3.5 h-3.5 text-ink-muted" />
        <input
          ref={inputRef}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder="Поиск загрузок"
          aria-label="Поиск загрузок"
          className="w-full bg-transparent text-xs text-ink placeholder:text-ink-faint pl-8 pr-12 py-1.5 outline-none"
        />
        {searchQuery ? (
          <button
            onClick={() => setSearchQuery("")}
            aria-label="Очистить поиск"
            className="absolute right-2.5 text-ink-muted hover:text-ink transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        ) : (
          <kbd className="absolute right-2 text-[10px] text-ink-faint border border-overlay/[0.08] rounded px-1 select-none">
            Ctrl F
          </kbd>
        )}
      </div>

      <span className="text-[11px] text-ink-faint tabular-nums ml-2 shrink-0">
        {hasSelection
          ? `Выбрано ${selected.length} из ${downloads.length}`
          : `В списке: ${downloads.length}`}
      </span>
    </div>
  );
}

function QueueSelect({
  icon: Icon,
  title,
  value,
  onChange,
  options,
  active,
}: {
  icon: React.ElementType;
  title: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  active?: boolean;
}) {
  return (
    <label
      title={title}
      className={cn(
        "relative flex items-center gap-1.5 pl-2 @max-6xl/toolbar:pr-2 @max-6xl/toolbar:py-1.5 rounded-md border bg-overlay/[0.04] cursor-pointer transition-colors",
        active
          ? "border-warning/40 text-warning"
          : "border-overlay/[0.08] text-ink-muted hover:text-ink"
      )}
    >
      <Icon className="w-3.5 h-3.5 shrink-0" />
      <ChevronDown className="w-3 h-3 shrink-0 @6xl/toolbar:hidden" />
      {/* Below xl the select overlays the whole control invisibly so the
          native dropdown still opens from the icon-only trigger. */}
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={title}
        className={cn(
          "bg-transparent text-xs font-medium outline-none cursor-pointer @6xl/toolbar:py-1.5 @6xl/toolbar:pr-1.5 @max-6xl/toolbar:absolute @max-6xl/toolbar:inset-0 @max-6xl/toolbar:w-full @max-6xl/toolbar:opacity-0",
          active ? "text-warning" : "text-inherit"
        )}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value} className="bg-raised text-ink">
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function GhostButton({
  icon: Icon,
  label,
  danger,
  disabled,
  onClick,
}: {
  icon: React.ElementType;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className={cn(
        "flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap",
        disabled
          ? "opacity-30 cursor-not-allowed text-ink-muted"
          : danger
          ? "text-ink-muted hover:bg-error/10 hover:text-error-soft"
          : "text-ink-muted hover:bg-overlay/[0.06] hover:text-ink"
      )}
    >
      <Icon className="w-3.5 h-3.5" />
      <span className="hidden @6xl/toolbar:inline">{label}</span>
    </button>
  );
}
