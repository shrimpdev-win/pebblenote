import { useCallback, useEffect, useId, useRef, useState } from "react";
import { currentLang, useT, type Key } from "../i18n";
import { settingsApi, type StorageCategory, type StorageUsage as Usage } from "../lib/api";
import styles from "./StorageUsage.module.css";

const CATEGORIES: { category: StorageCategory; label: Key }[] = [
  { category: "database", label: "settings.storage.database" },
  { category: "originals", label: "settings.storage.originals" },
  { category: "thumbnails", label: "settings.storage.thumbnails" },
  { category: "previews", label: "settings.storage.previews" },
  { category: "backups", label: "settings.storage.backups" },
  { category: "drafts", label: "settings.storage.drafts" },
  { category: "logs", label: "settings.storage.logs" },
  { category: "other", label: "settings.storage.other" },
];

// One request per settings WebView, including StrictMode and quick tab re-entry.
// Keep only the last successful measurement; failures never turn an old total into zero.
let pending: Promise<Usage> | null = null;
let previous: Usage | null = null;
function measure() {
  if (pending) return pending;
  const request = settingsApi.storageUsage().then((usage) => {
    // Reject a malformed count rather than rounding a u64 through Number or rendering zero.
    for (const value of [usage.totalBytes, ...usage.categories.map((part) => part.bytes)]) {
      if (!/^\d+$/.test(value)) throw new Error("Invalid storage byte count");
      BigInt(value);
    }
    previous = usage;
    return usage;
  });
  pending = request;
  void request.then(() => { if (pending === request) pending = null; }, () => { if (pending === request) pending = null; });
  return request;
}

/** Follow the app's 1024-based B/KB/MB display, extending it without Number conversion. */
function byteLabel(value: string) {
  const bytes = BigInt(value);
  const units = ["B", "KB", "MB", "GB", "TB", "PB", "EB"];
  let scale = 1n;
  let unit = 0;
  while (bytes >= scale * 1024n && unit < units.length - 1) { scale *= 1024n; unit++; }
  if (unit === 0) return `${bytes.toLocaleString(currentLang())} B`;
  if (unit === 1) return `${((bytes + scale / 2n) / scale).toLocaleString(currentLang())} KB`;
  const tenths = (bytes * 10n + scale / 2n) / scale;
  const decimal = new Intl.NumberFormat(currentLang()).formatToParts(1.1).find((part) => part.type === "decimal")?.value ?? ".";
  return `${(tenths / 10n).toLocaleString(currentLang())}${decimal}${tenths % 10n} ${units[unit]}`;
}

export function StorageUsage() {
  const t = useT();
  const headingId = useId();
  const [usage, setUsage] = useState<Usage | null>(() => previous);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++generation.current;
    setBusy(true);
    setError(null);
    try {
      const result = await measure();
      if (mounted.current && current === generation.current) setUsage(result);
    } catch (reason) {
      if (mounted.current && current === generation.current) setError(String(reason));
    } finally {
      if (mounted.current && current === generation.current) setBusy(false);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; generation.current++; };
  }, [refresh]);

  const partial = usage !== null && !usage.complete;
  const exactBytes = (value: string) => `${BigInt(value).toLocaleString(currentLang())} B`;
  return (
    <section className={styles.root} aria-labelledby={headingId}>
      <div className={styles.header}>
        <h3 id={headingId}>{t("settings.storage.title")}</h3>
        <button type="button" disabled={busy} onClick={() => void refresh()}>
          {error || partial ? t("common.retry") : t("common.refresh")}
        </button>
      </div>
      <p className={styles.hint}>{t("settings.storage.hint")}</p>
      {busy && <p role="status" className={styles.hint}>{t("settings.storage.loading")}</p>}
      {error && <p role="alert" className={styles.error}>{t("settings.storage.error")}<small>{error}</small></p>}
      {partial && <p role="alert" className={styles.error}>
        {t("settings.storage.partial", { failed: usage.failed.toLocaleString(currentLang()), skipped: usage.skipped.toLocaleString(currentLang()) })}
        {usage.limitReached && <> {t("settings.storage.limit")}</>}
      </p>}
      {usage && <>
        <dl className={styles.list}>
          <div className={styles.total}>
            <dt>{t(partial ? "settings.storage.knownTotal" : "settings.storage.total")}</dt>
            <dd title={exactBytes(usage.totalBytes)}>{byteLabel(usage.totalBytes)}</dd>
          </div>
          {CATEGORIES.map(({ category, label }) => {
            const part = usage.categories.find((item) => item.category === category);
            return <div key={category}>
              <dt>{t(label)}{part && !part.complete && <small>{t("settings.storage.incomplete")}</small>}</dt>
              <dd title={part ? exactBytes(part.bytes) : undefined}>{part ? byteLabel(part.bytes) : "—"}</dd>
            </div>;
          })}
        </dl>
        <p className={styles.hint}>{t("settings.storage.files", { n: usage.fileCount.toLocaleString(currentLang()) })}</p>
        <p className={styles.hint}>{t("settings.storage.checked")} <time dateTime={new Date(usage.measuredAtMs).toISOString()}>{new Date(usage.measuredAtMs).toLocaleString(currentLang())}</time></p>
      </>}
    </section>
  );
}
