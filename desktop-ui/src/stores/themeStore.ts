import { create } from "zustand";
import { backend } from "@/services/backend";

export const THEME_LABELS = {
  automatic: "Автоматическая",
  light: "Светлая",
  dark: "Тёмная",
} as const;

export type Theme = keyof typeof THEME_LABELS;

const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");

export const useThemeStore = create<{ theme: Theme }>(() => ({ theme: "automatic" }));

function applyTheme() {
  const { theme } = useThemeStore.getState();
  document.documentElement.dataset.theme =
    theme === "automatic" ? (systemTheme.matches ? "dark" : "light") : theme;
}

function readTheme(value: string | null) {
  const theme = value === "light" || value === "dark" ? value : "automatic";
  useThemeStore.setState({ theme });
  applyTheme();
}

export async function initializeTheme() {
  applyTheme();
  systemTheme.addEventListener("change", applyTheme);

  let receivedChange = false;
  await backend.onThemeChanged((value) => {
    receivedChange = true;
    readTheme(value);
  }).catch(() => {});

  const savedTheme = await backend.getUiValue("theme").catch(() => null);
  if (!receivedChange) readTheme(savedTheme);
}

export async function saveTheme(theme: Theme) {
  await backend.setUiValue("theme", theme);
  readTheme(theme);
}
