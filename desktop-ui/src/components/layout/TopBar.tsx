import { Minus, Square, X as CloseIcon } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { cn } from "@/lib/utils";

/** Slim frameless title strip: drag region + window controls, nothing else. */
export function TopBar() {
  return (
    <header
      data-tauri-drag-region
      className="flex items-center h-9 bg-surface border-b border-overlay/[0.06] shrink-0"
    >
      <div data-tauri-drag-region className="flex-1 h-full" />
      <div className="flex items-stretch self-stretch">
        <WinButton onClick={() => getCurrentWindow().minimize()} label="Свернуть">
          <Minus className="w-3.5 h-3.5" />
        </WinButton>
        <WinButton
          onClick={() => getCurrentWindow().toggleMaximize()}
          label="Развернуть или восстановить"
        >
          <Square className="w-3 h-3" />
        </WinButton>
        <WinButton onClick={() => getCurrentWindow().close()} label="Закрыть" danger>
          <CloseIcon className="w-3.5 h-3.5" />
        </WinButton>
      </div>
    </header>
  );
}

function WinButton({
  children,
  onClick,
  label,
  danger,
}: {
  children: React.ReactNode;
  onClick: () => void;
  label: string;
  danger?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      className={cn(
        "w-11 flex items-center justify-center text-ink-muted transition-colors",
        danger
          ? "hover:bg-error-hover hover:text-on-error"
          : "hover:bg-overlay/[0.06] hover:text-ink"
      )}
    >
      {children}
    </button>
  );
}
