import { currentLang, t } from "../i18n";

/** Prefixes of untranslated backend errors (src-tauri/src/error.rs). */
const TECHNICAL: [prefix: string, key: "error.io" | "error.db" | "error.app" | "error.data"][] = [
  ["io error:", "error.io"],
  ["database error:", "error.db"],
  ["connection pool error:", "error.db"],
  ["tauri error:", "error.app"],
  ["json error:", "error.data"],
];

/**
 * A readable message for a failed action (PRD-0.2 D-09). Backend messages that are already
 * localized pass through; raw technical ones get a localized sentence first and keep the
 * original text after it for support.
 */
export function errorText(error: unknown): string {
  const raw = String(error).trim();
  const message = raw.replace(/^Error:\s*/, "");
  const detail = message.length > 160 ? `${message.slice(0, 157)}…` : message;
  const match = TECHNICAL.find(([prefix]) => message.toLowerCase().startsWith(prefix));
  if (match) return `${t(match[1])} (${detail})`;
  // Internal errors are English only; another language never shows them alone.
  if (untranslated(message)) return `${t("error.unknown")} (${detail})`;
  return raw || t("error.unknown");
}

/** The cause alone, for messages that already say what failed: no second generic sentence. */
export function errorReason(error: unknown): string {
  const text = errorText(error);
  const generic = t("error.unknown");
  return text.startsWith(generic) ? text.slice(generic.length).trim() : text;
}

/** Plain ASCII text while the interface is not English: a backend message nobody translated. */
function untranslated(message: string): boolean {
  return currentLang() !== "en" && /[A-Za-z]/.test(message) && !/[^\x00-\x7F]/.test(message);
}
