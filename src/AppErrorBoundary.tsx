import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { Component, useEffect, useRef, type ReactNode } from "react";
import { useT } from "./i18n";
import styles from "./AppErrorBoundary.module.css";

function Recovery() {
  const t = useT();
  const surface = useRef<HTMLElement>(null);
  useEffect(() => {
    const label = getCurrentWebviewWindow().label;
    const note = /^note-(\d+)$/.exec(label);
    if (!note) return;
    const id = Number(note[1]);
    let disposed = false;
    // A note starts hidden. Subscribe before presenting the recovery surface,
    // and reject close/backup flushes until the user reloads the actual editor.
    // A crashed component cannot truthfully acknowledge that its edits are saved.
    const listening = listen<{ id: number; request: number }>("note://flush", (event) => {
      if (event.payload.id === id) {
        void invoke("note_flush_ack", { id, request: event.payload.request, success: false }).catch(() => {});
      }
    });
    void listening.then(async () => {
      const generation = (window as Window & { __PEBBLE_NOTE_GENERATION__?: string }).__PEBBLE_NOTE_GENERATION__;
      const channels = surface.current && getComputedStyle(surface.current).backgroundColor.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
      const color = channels ? channels.slice(1, 4).map(Number) : [249, 249, 251];
      for (let attempt = 0; attempt < 3 && !disposed; attempt++) {
        try { await invoke("note_surface_ready", { generation, color }); return; }
        catch { if (attempt < 2) await new Promise((resolve) => window.setTimeout(resolve, 100 * (attempt + 1))); }
      }
    }).catch(() => {});
    return () => { disposed = true; void listening.then((off) => off()).catch(() => {}); };
  }, []);
  return (
    <main ref={surface} className={styles.recovery} data-note-surface>
      <div role="alert">
        <h1>{t("app.renderFailed")}</h1>
        <p>{t("app.renderRecovery")}</p>
      </div>
      <button autoFocus onClick={() => window.location.reload()}>{t("app.reloadWindow")}</button>
    </main>
  );
}

/** A failed React render or lazy import must leave a usable recovery action.
 * Reload is explicit: an automatic retry could discard an in-flight edit.
 */
export default class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() { return this.state.failed ? <Recovery /> : this.props.children; }
}
