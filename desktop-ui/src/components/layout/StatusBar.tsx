import { useEffect, useState } from "react";
import { Activity, Clock, Gauge, ListX, RotateCcw, Wifi } from "lucide-react";
import { useDownloadsStore } from "@/stores/downloadsStore";
import { formatSpeed } from "@/lib/utils";

const LIMIT_PRESETS = [0, 512, 1024, 5120, 10240];

export function StatusBar() {
  const downloads = useDownloadsStore((s) => s.downloads);
  const settings = useDownloadsStore((s) => s.settings);
  const saveSettings = useDownloadsStore((s) => s.saveSettings);
  // One call rather than one per failure: after a dropped connection the
  // list can be long, and the engine already knows which rows qualify.
  const retryFailed = useDownloadsStore((s) => s.retryFailed);
  const missingIds = useDownloadsStore((s) => s.missingIds);
  const removeDownloads = useDownloadsStore((s) => s.removeDownloads);
  const refreshMissing = useDownloadsStore((s) => s.refreshMissing);
  // Only ids still in the list (one may have been removed meanwhile).
  const missing = missingIds.filter((id) => downloads.some((d) => d.id === id));

  const active = downloads.filter(
    (d) => d.status === "downloading" || d.status === "pausing"
  );
  const queued = downloads.filter((d) => d.status === "queued");
  const failed = downloads.filter((d) => d.status === "failed");
  const totalSpeed = active.reduce((acc, d) => acc + d.speedBytesPerSec, 0);

  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);

  const [version, setVersion] = useState("");
  useEffect(() => {
    import("@tauri-apps/api/app")
      .then(({ getVersion }) => getVersion())
      .then(setVersion)
      .catch(() => {});
  }, []);

  const limit = settings?.speedLimitKbps ?? 0;
  const limitOptions = LIMIT_PRESETS.includes(limit)
    ? LIMIT_PRESETS
    : [...LIMIT_PRESETS, limit].sort((a, b) => a - b);

  return (
    <footer className="flex items-center gap-4 h-7 px-4 bg-surface/90 backdrop-blur-xl border-t border-overlay/[0.06] shrink-0 text-[11px] text-ink-muted">
      <div className="flex items-center gap-1.5">
        <Activity className="w-3 h-3" />
        <span>
          Активных: {active.length}{queued.length > 0 ? ` · В очереди: ${queued.length}` : ""}
        </span>
      </div>
      {totalSpeed > 0 && (
        <div className="flex items-center gap-1.5">
          <Wifi className="w-3 h-3" />
          <span className="tabular-nums">{formatSpeed(totalSpeed)}</span>
        </div>
      )}
      {failed.length > 0 && (
        <div className="flex items-center gap-1.5 text-error-soft/90">
          <span>
            Ошибок: {failed.length}
          </span>
          <button
            onClick={retryFailed}
            className="flex items-center gap-1 hover:text-error-soft underline underline-offset-2 transition-colors"
            title="Повторить все загрузки с ошибками"
          >
            <RotateCcw className="w-3 h-3" />
            Повторить
          </button>
        </div>
      )}
      {missing.length > 0 && (
        <div className="flex items-center gap-1.5 text-warning/90">
          <span>
            Файлов нет на диске: {missing.length}
          </span>
          <button
            onClick={async () => {
              // List entries only: the files are already gone.
              await removeDownloads(missing, false);
              refreshMissing();
            }}
            className="flex items-center gap-1 hover:text-warning underline underline-offset-2 transition-colors"
            title="Убрать из списка загрузки, файлы которых перемещены или удалены"
          >
            <ListX className="w-3 h-3" />
            Убрать
          </button>
        </div>
      )}
      <div className="flex-1" />
      {settings && (
        <div
          className="flex items-center gap-1.5"
          title="Общее ограничение скорости всех загрузок"
        >
          <Gauge className="w-3 h-3" />
          <select
            value={limit}
            onChange={(e) =>
              saveSettings({ ...settings, speedLimitKbps: Number(e.target.value) })
            }
            className="bg-transparent text-[11px] text-ink-muted outline-none cursor-pointer hover:text-ink transition-colors"
          >
            {limitOptions.map((v) => (
              <option key={v} value={v} className="bg-raised text-ink">
                {v === 0
                  ? "Без ограничений"
                  : v >= 1024
                  ? `${(v / 1024).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} МБ/с`
                  : `${v} КБ/с`}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="flex items-center gap-1.5">
        <Clock className="w-3 h-3" />
        <span>
          {now.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}
        </span>
      </div>
      {version && <span className="text-ink-faint">v{version}</span>}
    </footer>
  );
}
