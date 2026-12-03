import { cn } from "@/lib/utils";
import { useDownloadsStore } from "@/stores/downloadsStore";
import type { DownloadStatus } from "@/types";

const config: Record<DownloadStatus, { label: string; dot: string }> = {
  downloading: { label: "Загрузка", dot: "bg-info" },
  pausing: { label: "Приостановка", dot: "bg-warning" },
  paused: { label: "На паузе", dot: "bg-warning" },
  completed: { label: "Завершена", dot: "bg-success" },
  failed: { label: "Ошибка", dot: "bg-error-soft" },
  queued: { label: "В очереди", dot: "bg-ink-dim" },
  merging: { label: "Объединение", dot: "bg-accent" },
};

/** `id` lets a completed download show "File missing" when its file is gone (#33). */
export function StatusBadge({ status, id }: { status: DownloadStatus; id?: string }) {
  const missing = useDownloadsStore(
    (s) => status === "completed" && id !== undefined && s.missingIds.includes(id)
  );
  const { label, dot } = missing
    ? { label: "Файл отсутствует", dot: "bg-warning" }
    : config[status];
  return (
    <span
      className="inline-flex items-center gap-1.5 text-[11px] text-ink-mid"
      title={missing ? "Файл перемещён или удалён" : undefined}
    >
      <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", dot)} />
      {label}
    </span>
  );
}
