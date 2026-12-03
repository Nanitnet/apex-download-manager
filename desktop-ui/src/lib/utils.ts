import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const byteUnits = ["Б", "КБ", "МБ", "ГБ", "ТБ", "ПБ"];
const byteNumber = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });

export function formatBytes(bytes: number): string {
  const index = Math.min(byteUnits.length - 1, bytes > 1 ? Math.floor(Math.log2(bytes) / 10) : 0);
  return `${byteNumber.format(bytes / 1024 ** index)} ${byteUnits[index]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/с`;
}

import type { Category, CategoryRule } from "@/types";

export const CATEGORY_LABELS: Record<Category, string> = {
  Video: "Видео",
  Music: "Музыка",
  Programs: "Программы",
  Archives: "Архивы",
  Documents: "Документы",
  Images: "Изображения",
  Other: "Другое",
};

// Mirrors category_for_type in src-tauri/src/models.rs.
export function categoryForType(
  type: string,
  rules?: CategoryRule[]
): Category {
  const t = type.toUpperCase();
  // A rule the user wrote wins over the built-in table below, so the filter
  // chips agree with where the engine actually files things.
  const claimed = rules?.find((r) =>
    r.extensions.some((e) => e.trim().toUpperCase() === t)
  );
  if (claimed) return claimed.category;
  if (["MP4", "MKV", "AVI", "MOV", "WEBM", "WMV", "FLV", "M4V"].includes(t)) return "Video";
  if (["MP3", "FLAC", "WAV", "M4A", "AAC", "OGG", "WMA"].includes(t)) return "Music";
  if (["EXE", "MSI", "DMG", "PKG", "DEB", "RPM", "APK", "ISO", "IMG", "MSU", "APPIMAGE"].includes(t)) return "Programs";
  if (["ZIP", "RAR", "7Z", "TAR", "GZ", "BZ2", "XZ", "CAB"].includes(t)) return "Archives";
  if (["PDF", "DOC", "DOCX", "XLS", "XLSX", "PPT", "PPTX", "TXT", "EPUB", "CSV", "MD"].includes(t)) return "Documents";
  if (["JPG", "JPEG", "PNG", "GIF", "WEBP", "SVG", "BMP", "TIFF"].includes(t)) return "Images";
  return "Other";
}

// Errors that usually mean the address stopped working (signed links that
// expired, a session that ended) rather than a network problem. Matches
// both "server returned 403 Forbidden" and reqwest's "(410 Gone)" wording.
export function looksLikeExpiredLink(error: string | null | undefined): boolean {
  return !!error && /\b(401|403|404|410)\b/.test(error);
}

export function formatETA(seconds: number): string {
  if (seconds <= 0) return "--";
  if (seconds < 60) return `${seconds} с`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} мин ${seconds % 60} с`;
  return `${Math.floor(seconds / 3600)} ч ${Math.floor((seconds % 3600) / 60)} мин`;
}
