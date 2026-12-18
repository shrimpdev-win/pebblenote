import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { Component, useEffect, useRef, type ReactNode } from "react";
import { useT } from "./i18n";
import {
  BOOT_HYDRATION_RETRY_DELAYS,
  readNoteGeneration,
  RetryAbortedError,
  retryWithBackoff,
  SURFACE_READY_RETRY_DELAYS,
} from "./lib/retry";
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
    const controller = new AbortController();
    let unlisten: (() => void) | undefined;
    // A note starts hidden. Subscribe before presenting the recovery surface,
    // and reject close/backup flushes until the user reloads the actual editor.
    // A crashed component cannot truthfully acknowledge that its edits are saved.
    const subscribe = retryWithBackoff(
      () => listen<{ id: number; request: number }>("note://flush", (event) => {
        if (event.payload.id === id) {
          void invoke("note_flush_ack", { id, request: event.payload.request, success: false }).catch(() => {});
        }
      }),
      { delays: BOOT_HYDRATION_RETRY_DELAYS, signal: controller.signal },
    ).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    void subscribe.then(async () => {
      if (disposed) return;
      const generation = readNoteGeneration();
      const channels = surface.current && getComputedStyle(surface.current).backgroundColor.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
      const color = channels ? channels.slice(1, 4).map(Number) : [249, 249, 251];
      await retryWithBackoff(async () => {
        if (disposed || readNoteGeneration() !== generation) throw new RetryAbortedError();
        await invoke("note_surface_ready", { generation, color });
      }, {
        delays: SURFACE_READY_RETRY_DELAYS,
        signal: controller.signal,
      });
    }).catch(() => {});
    return () => {
      disposed = true;
      controller.abort();
      unlisten?.();
    };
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
