import { useEffect, useId, useRef } from "react";
import { useT } from "../i18n";
import { trapTab } from "./focusTrap";
import styles from "./ConfirmDialog.module.css";

/** Asks before something that cannot be undone. Focus starts on Cancel and returns to the opener. */
export function ConfirmDialog({ title, message, confirmLabel, busy, onCancel, onConfirm }: {
  title: string; message: string; confirmLabel: string; busy: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const t = useT();
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    cancel.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  return <div className={styles.overlay} onKeyDown={(event) => {
    event.stopPropagation();
    if (event.key === "Escape") { event.preventDefault(); if (!busy) onCancel(); }
    trapTab(event, panel.current);
  }}>
    <div ref={panel} className={styles.dialog} role="alertdialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-message`} aria-busy={busy}>
      <strong id={`${id}-title`}>{title}</strong>
      <p id={`${id}-message`}>{message}</p>
      <div className={styles.buttons}>
        <button ref={cancel} type="button" disabled={busy} onClick={onCancel}>{t("common.cancel")}</button>
        <button type="button" className={styles.danger} disabled={busy} onClick={onConfirm}>{busy ? t("common.loading") : confirmLabel}</button>
      </div>
    </div>
  </div>;
}
