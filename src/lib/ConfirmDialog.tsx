import { useEffect, useRef } from "react";
import { useT } from "../i18n";
import styles from "./ConfirmDialog.module.css";

export function ConfirmDialog({ title, message, confirmLabel, busy, onCancel, onConfirm }: {
  title: string; message: string; confirmLabel: string; busy: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const t = useT();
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
    if (event.key === "Tab") {
      const buttons = [...(panel.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
      event.preventDefault();
      buttons[(current + (event.shiftKey ? buttons.length - 1 : 1)) % buttons.length]?.focus();
    }
  }}>
    <div ref={panel} className={styles.dialog} role="alertdialog" aria-modal="true" aria-labelledby="bulk-confirm-title" aria-describedby="bulk-confirm-message" aria-busy={busy}>
      <strong id="bulk-confirm-title">{title}</strong>
      <p id="bulk-confirm-message">{message}</p>
      <div className={styles.buttons}>
        <button ref={cancel} type="button" disabled={busy} onClick={onCancel}>{t("common.cancel")}</button>
        <button type="button" className={styles.danger} disabled={busy} onClick={onConfirm}>{busy ? t("common.loading") : confirmLabel}</button>
      </div>
    </div>
  </div>;
}
