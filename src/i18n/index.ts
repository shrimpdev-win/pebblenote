import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { settingsApi, type AppSettings } from "../lib/api";
import { BOOT_HYDRATION_RETRY_DELAYS, retryWithBackoff } from "../lib/retry";
import { en } from "./en";
import { ja } from "./ja";
import { ko, type Dict, type Key } from "./ko";
import { singular } from "./plural";
import { zhCN } from "./zh-CN";
import { zhTW } from "./zh-TW";

export type Lang = "ko" | "en" | "ja" | "zh-CN" | "zh-TW";

export const LANGUAGES: { id: Lang; name: string }[] = [
  { id: "ko", name: "한국어" },
  { id: "en", name: "English" },
  { id: "ja", name: "日本語" },
  { id: "zh-CN", name: "简体中文" },
  { id: "zh-TW", name: "繁體中文" },
];

const DICTS: Record<Lang, Dict> = { ko, en, ja, "zh-CN": zhCN, "zh-TW": zhTW };

/** Until settings load, guess from the webview locale (WebView2 follows the Windows UI language). */
function guess(): Lang {
  const l = navigator.language.toLowerCase();
  if (l.startsWith("ko")) return "ko";
  if (l.startsWith("ja")) return "ja";
  if (l.startsWith("zh")) return /hant|-tw|-hk|-mo/.test(l) ? "zh-TW" : "zh-CN";
  return "en";
}

let current: Lang = guess();
const listeners = new Set<() => void>();

function setLang(lang: Lang) {
  if (!DICTS[lang]) return;
  document.documentElement.lang = lang;
  if (lang === current) return;
  current = lang;
  listeners.forEach((l) => l());
}

/** Loads the language once per window and follows later changes (resolved by Rust from "system"). */
let started = false;
function start() {
  if (started) return;
  started = true;
  setLang(current);
  let receivedChange = false;
  const controller = new AbortController();
  const apply = (s: Pick<AppSettings, "resolvedLanguage">) => s.resolvedLanguage && setLang(s.resolvedLanguage as Lang);
  const ready = listen<AppSettings>("settings://changed", (e) => {
    receivedChange = true;
    controller.abort();
    apply(e.payload);
  }).catch(() => {});
  void ready.then(() =>
    retryWithBackoff(() => settingsApi.getAll(), {
      delays: BOOT_HYDRATION_RETRY_DELAYS,
      signal: controller.signal,
    }),
  ).then((s) => { if (!receivedChange) apply(s); }).catch(() => {});
}

export function t(key: Key, vars?: Record<string, string | number>): string {
  let s = DICTS[current][key] ?? ko[key];
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  // English is the only dictionary with plural nouns after a count: "1 days" -> "1 day"
  // (PRD-0.2 D-14). Other languages do not inflect.
  if (current === "en" && vars && Number(String(vars.n ?? "").replace(/,/g, "")) === 1) s = singular(s);
  return s;
}

export function currentLang(): Lang {
  return current;
}

/** Re-renders the component when the language changes and returns `t`. */
export function useT() {
  const [, force] = useState(0);
  useEffect(() => {
    start();
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return t;
}

export type { Key };
