import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useRef, useState } from "react";
import appIcon from "../assets/app-icon.png";
import { t, useT, type Key } from "../i18n";
import { api, settingsApi, type ShortcutAction } from "../lib/api";
import { errorText } from "../lib/errors";
import { shortcutConflict } from "../lib/shortcutConflicts";
import { acceleratorLabels } from "../lib/shortcutLabels";
import styles from "./Welcome.module.css";

const ACTIONS: { action: ShortcutAction; label: Key }[] = [
  { action: "flyout", label: "welcome.shortcut.flyout" },
  { action: "newNote", label: "welcome.shortcut.newNote" },
  { action: "toggleNotes", label: "welcome.shortcut.toggleNotes" },
];

/**
 * First-run welcome and consent (PRD-0.2 C-01). Clipboard history does not start until
 * "Start" is pressed; "Later" closes the window and it comes back on the next launch.
 */
export default function Welcome() {
  useT();
  const [shortcuts, setShortcuts] = useState<Partial<Record<ShortcutAction, string>>>({});
  const [autostart, setAutostart] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actionActive = useRef(false);

  useEffect(() => {
    let disposed = false;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      settingsApi.shortcuts()
        .then((list) => {
          if (!disposed && current === revision) setShortcuts(Object.fromEntries(list.map((entry) => [entry.action, entry.accelerator])));
        })
        .catch((e) => { if (!disposed && current === revision) setError(errorText(e)); });
    };
    refresh();
    // The user can change these in the settings window while onboarding stays open.
    window.addEventListener("focus", refresh);
    return () => { disposed = true; window.removeEventListener("focus", refresh); };
  }, []);

  const perform = async (work: () => Promise<unknown>) => {
    if (actionActive.current) return;
    actionActive.current = true;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(errorText(e));
    } finally {
      actionActive.current = false;
      setBusy(false);
    }
  };

  const changeShortcuts = () => perform(async () => {
    // The settings window reads this on open (shared localStorage, same origin).
    localStorage.setItem("pn.settings.section", "shortcuts");
    await api.openPanel("settings");
  });

  return (
    <main className={styles.root}>
      {/* Everything fits the 660×640 window at the default text size. Larger text scrolls the
          content; the autostart choice and Start/Later stay in view in the footer. */}
      <div className={styles.content}>
      <header className={styles.head}>
        <img src={appIcon} alt="" width={48} height={48} draggable={false} />
        <div>
          <h1>{t("welcome.title")}</h1>
          <p>{t("welcome.intro")}</p>
        </div>
      </header>

      <section className={styles.card} aria-labelledby="welcome-history">
        <h2 id="welcome-history">{t("welcome.history.title")}</h2>
        <ul>
          <li>{t("welcome.history.local")}</li>
          <li>{t("welcome.history.private")}</li>
          <li>{t("welcome.history.retention")}</li>
        </ul>
      </section>

      <section className={styles.card} aria-labelledby="welcome-shortcuts">
        <h2 id="welcome-shortcuts">{t("welcome.shortcuts.title")}</h2>
        <dl className={styles.shortcuts}>
          {ACTIONS.map(({ action, label }) => {
            const accelerator = shortcuts[action];
            const conflict = shortcutConflict(accelerator);
            return (
              <div key={action}>
                <dt>
                  {accelerator === undefined
                    ? "…"
                    : accelerator.trim()
                      ? acceleratorLabels(accelerator).map((key, index) => <kbd key={`${key}-${index}`}>{key}</kbd>)
                      : <span style={{ color: "var(--sub)", fontSize: "12px" }}>{t("settings.shortcutUnset")}</span>}
                </dt>
                <dd>
                  {t(label)}
                  {conflict && <small className={styles.conflict}>⚠ {t(conflict)}</small>}
                </dd>
              </div>
            );
          })}
        </dl>
        <button type="button" className={styles.link} disabled={busy} onClick={changeShortcuts}>{t("welcome.shortcuts.change")}</button>
      </section>

      <section className={styles.card} aria-labelledby="welcome-tray">
        <h2 id="welcome-tray">{t("welcome.tray.title")}</h2>
        <p>{t("welcome.tray.body")}</p>
      </section>

      </div>

      <footer className={styles.actions}>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <label className={styles.check}>
          <input type="checkbox" checked={autostart} disabled={busy} onChange={(e) => setAutostart(e.target.checked)} />
          {t("welcome.autostart")}
        </label>
        <div className={styles.buttons}>
          <button type="button" onClick={() => void perform(() => getCurrentWindow().close())} disabled={busy}>{t("welcome.later")}</button>
          <button type="button" className={styles.primary} onClick={() => void perform(() => invoke("onboarding_finish", { autostart }))} disabled={busy}>{t("welcome.start")}</button>
        </div>
      </footer>
    </main>
  );
}
