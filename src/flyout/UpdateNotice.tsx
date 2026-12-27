import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { settingsApi } from "../lib/api";
import { errorText } from "../lib/errors";
import { currentVersion } from "../lib/update";
import { setAutoCheck, skipRelease, useUpdateNotice } from "../lib/updateNotice";
import styles from "./UpdateNotice.module.css";

function DownloadIcon() {
  return <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 4v11M6.5 10.5L12 16l5.5-5.5M6 20h12" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

export function UpdateNotice({ visible, onDismiss }: { visible: boolean; onDismiss: () => void }) {
  const t = useT();
  const release = useUpdateNotice();
  const [later, setLater] = useState<string>();
  const [expanded, setExpanded] = useState<string>();
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const open = !!release && expanded === release.version;

  useEffect(() => {
    if (!visible || !open) setExpanded(undefined);
  }, [visible, open]);

  useEffect(() => {
    if (!open) return;
    const close = () => setExpanded(undefined);
    const outside = (event: Event) => {
      const node = event.target as Node;
      if (!panel.current?.contains(node) && !trigger.current?.contains(node)) close();
    };
    panel.current?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("blur", close);
    };
  }, [open]);

  if (!release || later === release.version) return null;
  const { version, date } = release;
  const label = t("update.notice", { version });
  const close = () => {
    setExpanded(undefined);
    trigger.current?.focus();
  };
  const dismiss = (saved: boolean) => {
    if (!saved) { setError(t("update.saveFailed")); return; }
    setExpanded(undefined);
    onDismiss();
  };
  return <>
    <button type="button" ref={trigger} className={styles.trigger} title={label} aria-label={label}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => {
        setError("");
        setExpanded(open ? undefined : version);
      }}><DownloadIcon /></button>
    {open && <div ref={panel} className={styles.popover} role="dialog" aria-label={label} title="" tabIndex={-1}
      onMouseDown={e => e.stopPropagation()} onKeyDown={e => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); close(); }
      }}>
      <div className={styles.heading}>
        <span><DownloadIcon /></span>{t("update.title")}
        <button type="button" aria-label={t("update.close")} onClick={close}>×</button>
      </div>
      <div className={styles.versions}>
        <span>v{currentVersion}</span> → <span>v{version}</span>{date && <time>{date}</time>}
      </div>
      <button type="button" className={styles.download} onClick={async () => {
        try { await settingsApi.openUpdatePage(); close(); }
        catch (e) { setError(errorText(e)); }
      }}>{t("update.download")} ↗</button>
      <div className={styles.options}>
        <button type="button" onClick={() => { setLater(version); dismiss(true); }}>{t("update.later")}</button>
        <button type="button" onClick={() => dismiss(skipRelease(version))}>{t("update.skip")}</button>
      </div>
      <button type="button" className={styles.mute} onClick={() => dismiss(setAutoCheck(false))}>{t("update.disable")}</button>
      {error && <div role="alert">{error}</div>}
    </div>}
  </>;
}
