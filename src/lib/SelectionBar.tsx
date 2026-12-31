import type { ReactNode } from "react";
import { useT } from "../i18n";
import type { useSelection } from "./useSelection";
import styles from "./SelectionBar.module.css";

export function SelectionBar({ selection, busy = false, available, children, extra, className, returnFocus }: {
  selection: ReturnType<typeof useSelection>; busy?: boolean; available: number; children?: ReactNode; extra?: ReactNode; className?: string;
  /** Called after Clear selection and Done, which take their own button away with the focus. */
  returnFocus?: () => void;
}) {
  const t = useT();
  return <div className={className ? `${styles.bar} ${className}` : styles.bar} role="group" aria-label={t("selection.actions")} aria-busy={busy}>
    {!selection.active ? <button type="button" disabled={!available || busy} onClick={selection.start}>{t("selection.start")}</button> : <>
      <span className={styles.count} role="status">{t("selection.count", { n: selection.ids.size })}</span>
      <button type="button" disabled={!available || busy} onClick={selection.all} title={t("selection.loadedHint")}>{t("selection.allLoaded")}</button>
      <button type="button" disabled={!selection.ids.size || busy} onClick={() => { selection.clear(); returnFocus?.(); }}>{t("selection.clear")}</button>
      <button type="button" disabled={busy} onClick={() => { selection.finish(); returnFocus?.(); }}>{t("selection.done")}</button>
      <fieldset disabled={busy || !selection.ids.size} className={styles.actions}>{children}</fieldset>
    </>}
    {extra}
  </div>;
}
