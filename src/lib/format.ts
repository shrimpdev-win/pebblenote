import { currentLang, t } from "../i18n";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function relativeTime(ms: number, now = Date.now()): string {
  const diff = Math.max(0, now - ms);
  if (diff < MINUTE) return t("time.justNow");
  if (diff < HOUR) return t("time.minutesAgo", { n: Math.floor(diff / MINUTE) });
  if (diff < DAY) return t("time.hoursAgo", { n: Math.floor(diff / HOUR) });
  if (diff < 2 * DAY) return t("time.yesterday");
  if (diff < 30 * DAY) return t("time.daysAgo", { n: Math.floor(diff / DAY) });
  return new Date(ms).toLocaleDateString(currentLang());
}

export function byteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Program files that are not called what people call the program. */
const APP_NAMES: Record<string, string> = {
  excel: "Excel", winword: "Word", powerpnt: "PowerPoint", onenote: "OneNote", outlook: "Outlook", olk: "Outlook",
  msedge: "Edge", "ms-teams": "Teams", code: "VS Code", windowsterminal: "Windows Terminal", snippingtool: "Snipping Tool", hwp: "HWP",
};

/** "chrome.exe" → "Chrome", "WINWORD.EXE" → "Word". */
export function appName(exe: string | null): string | null {
  if (!exe) return null;
  const base = exe.replace(/\.exe$/i, "");
  return APP_NAMES[base.toLowerCase()] ?? base.charAt(0).toUpperCase() + base.slice(1);
}

export function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}
