import { motion } from "framer-motion";
import { cn } from "@/lib/utils";
import type { DownloadStatus, Segment } from "@/types";
import { SegmentMap } from "./SegmentMap";

interface Props {
  progress: number;
  status: DownloadStatus;
  segments?: Segment[];
}

export function ProgressCell({ progress, status, segments }: Props) {
  const color =
    status === "completed"
      ? "bg-success"
      : status === "failed"
      ? "bg-error"
      : status === "paused" || status === "pausing"
      ? "bg-warning"
      : "bg-accent";

  const showMap =
    status === "downloading" && segments !== undefined && segments.length > 1;

  return (
    <div className="min-w-[120px]">
      <div className="flex items-center gap-2">
        <div className="flex-1 h-1.5 bg-overlay/[0.07] rounded-full overflow-hidden">
          <motion.div
            className={cn("h-full rounded-full", color)}
            // Mount at the real value: rows remount when they scroll back
            // into the virtual window, and a regrow from 0 reads as lost
            // progress. Changes after mount still animate.
            initial={false}
            animate={{ width: `${progress}%` }}
            transition={{ duration: 0.6, ease: "easeOut" }}
          />
        </div>
        <span className="text-xs text-ink-muted w-8 text-right tabular-nums">
          {Math.round(progress)}%
        </span>
      </div>
      {/* Glanceable extra - dropped at narrow widths along with the toolbar
          labels; the details panel still shows the full map. */}
      {showMap && (
        <div className="hidden xl:flex items-center gap-2 mt-1">
          <SegmentMap segments={segments} className="flex-1 h-[3px]" />
          <span className="w-8" />
        </div>
      )}
    </div>
  );
}
