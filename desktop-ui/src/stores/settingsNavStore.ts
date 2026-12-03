import { create } from "zustand";
import {
  Clapperboard,
  FolderTree,
  Gauge,
  Globe,
  Info,
  RefreshCw,
  Rocket,
} from "lucide-react";

/** Settings pages. The sidebar lists them; the Settings page renders one. */
export type SettingsTab =
  | "general"
  | "downloads"
  | "folders"
  | "browser"
  | "video"
  | "updates"
  | "about";

export const SETTINGS_TABS: {
  id: SettingsTab;
  label: string;
  icon: React.ElementType;
  blurb: string;
}[] = [
  { id: "general", label: "Общие", icon: Rocket, blurb: "Тема, запуск, уведомления, сочетания клавиш и действия после загрузки" },
  { id: "downloads", label: "Загрузки", icon: Gauge, blurb: "Папка загрузок, очередь, скорость и прокси" },
  { id: "folders", label: "Папки", icon: FolderTree, blurb: "Сортировка загрузок по папкам" },
  { id: "browser", label: "Браузер", icon: Globe, blurb: "Перехват загрузок через расширение браузера" },
  { id: "video", label: "Видео", icon: Clapperboard, blurb: "yt-dlp, FFmpeg и Deno для скачивания видео" },
  { id: "updates", label: "Обновления", icon: RefreshCw, blurb: "Версия и обновления программы" },
  { id: "about", label: "О программе", icon: Info, blurb: "Версия, GitHub, отчёты об ошибках, лицензия и поддержка" },
];

export const SETTINGS_GROUPS: { label: string; tabs: SettingsTab[] }[] = [
  { label: "Настройки", tabs: ["general", "downloads", "folders"] },
  { label: "Интеграции", tabs: ["browser", "video"] },
  { label: "Программа", tabs: ["updates", "about"] },
];

interface SettingsNavState {
  tab: SettingsTab;
  query: string;
  setTab: (tab: SettingsTab) => void;
  setQuery: (query: string) => void;
}

export const useSettingsNav = create<SettingsNavState>((set) => ({
  tab: "general",
  query: "",
  // Picking a page ends a search, so the page shows in full.
  setTab: (tab) => set({ tab, query: "" }),
  setQuery: (query) => set({ query }),
}));
