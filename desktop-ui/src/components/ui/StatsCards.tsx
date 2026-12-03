import { motion } from "framer-motion";
import { Download, CheckCircle, TrendingUp, Clock } from "lucide-react";
import { useDownloadsStore } from "@/stores/downloadsStore";
import { formatBytes, formatSpeed } from "@/lib/utils";

export function StatsCards() {
  const downloads = useDownloadsStore((s) => s.downloads);
  const active = downloads.filter(
    (d) => d.status === "downloading" || d.status === "pausing"
  );
  const completed = downloads.filter((d) => d.status === "completed");
  const totalSpeed = active.reduce((a, d) => a + d.speedBytesPerSec, 0);
  const totalDownloaded = downloads.reduce((a, d) => a + d.downloadedBytes, 0);

  const cards = [
    { label: "Активные", value: active.length.toString(), sub: "Загружаются", icon: Download },
    { label: "Завершено", value: completed.length.toString(), sub: "Всего файлов", icon: CheckCircle },
    { label: "Общая скорость", value: totalSpeed > 0 ? formatSpeed(totalSpeed) : "Нет загрузок", sub: "Все загрузки", icon: TrendingUp },
    { label: "Загружено", value: formatBytes(totalDownloaded), sub: "За всё время", icon: Clock },
  ];

  return (
    <div className="grid grid-cols-4 gap-3 p-4">
      {cards.map((card) => {
        const Icon = card.icon;
        return (
          <motion.div
            key={card.label}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.15 }}
            className="p-4 rounded-[10px] bg-card border border-overlay/[0.06]"
          >
            <div className="flex items-center justify-between mb-3">
              <span className="text-xs text-ink-muted font-medium">{card.label}</span>
              <Icon className="w-4 h-4 text-ink-faint" />
            </div>
            <p className="text-xl font-semibold text-ink tabular-nums">{card.value}</p>
            <p className="text-[10px] text-ink-muted mt-0.5">{card.sub}</p>
          </motion.div>
        );
      })}
    </div>
  );
}
