import { useEffect, useMemo, useSyncExternalStore } from "react";
import { checkUpdate, currentVersion, evaluateRelease, UPDATE_SLUG, type UpdateResult } from "./update";

const AUTO = "pn.update.auto";
const SKIP = "pn.update.skip";
const CACHE = "pn.update.cache";
const TTL = 12 * 60 * 60 * 1000;
const CHANGE = "pn-update-change";

function read(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { return false; }
  window.dispatchEvent(new Event(CHANGE));
  return true;
}

function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith("pn.update.")) notify();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE, notify);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE, notify);
  };
}

export function useUpdatePreferences() {
  const auto = useSyncExternalStore(subscribe, () => read(AUTO) === "1");
  const skipped = useSyncExternalStore(subscribe, () => read(SKIP));
  return { auto, skipped };
}

export function setAutoCheck(enabled: boolean) {
  return write(AUTO, enabled ? "1" : null);
}
export const clearSkipped = () => write(SKIP, null);
export const skipRelease = (version: string) => write(SKIP, version);

function cached(raw: string | null) {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    const age = Date.now() - data.checked;
    if (data.installed !== currentVersion || !Number.isFinite(data.checked) || age < 0 || age >= TTL) return null;
    if (data.version === null) return { release: null };
    const result = evaluateRelease(currentVersion, { slug: UPDATE_SLUG, version: data.version });
    if (result.state !== "available") return null;
    const date = typeof data.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data.date) ? data.date : undefined;
    return { release: { version: result.version, date } };
  } catch { return null; }
}

export async function checkAndCache(): Promise<UpdateResult> {
  const result = await checkUpdate();
  if (result.state !== "failed") {
    write(CACHE, JSON.stringify({
      installed: currentVersion, checked: Date.now(),
      version: result.state === "available" ? result.version : null,
      date: result.state === "available" ? result.date : undefined,
    }));
  }
  return result;
}

// Only the startup-created flyout owns automatic checks. Settings and notes never schedule them.
export function useUpdateNotice() {
  const { auto, skipped } = useUpdatePreferences();
  const raw = useSyncExternalStore(subscribe, () => read(CACHE));
  const entry = useMemo(() => cached(raw), [raw]);
  useEffect(() => {
    if (!auto) return;
    const timer = window.setTimeout(() => {
      if (read(AUTO) === "1" && !cached(read(CACHE))) void checkAndCache();
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [auto]);
  const release = entry?.release;
  return auto && release && release.version !== skipped ? release : null;
}
