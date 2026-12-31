import { useEffect, useId, useRef, useState } from "react";
import { useT } from "../i18n";
import { settingsApi, type ShortcutAction } from "../lib/api";
import { Icon } from "../lib/Icon";
import { shortcutConflict } from "../lib/shortcutConflicts";
import { acceleratorLabels } from "../lib/shortcutLabels";
import styles from "./Settings.module.css";
import { isComposingKey } from "../lib/keyboard";

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "OS", "AltGraph"]);

/**
 * KeyboardEvent.code -> key token stored in the accelerator. Every token must be accepted by
 * the global-hotkey parser (global-hotkey/src/hotkey.rs `parse_key`) and must not contain "+".
 * Letters, digits and F1~F24 are handled by regex in `keyToken`.
 */
const CODE_TOKENS: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Escape: "Esc",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Insert: "Insert",
  Delete: "Delete",
  PrintScreen: "PrintScreen",
  ScrollLock: "ScrollLock",
  Pause: "Pause",
  NumpadAdd: "NumAdd",
  NumpadSubtract: "NumSubtract",
  NumpadMultiply: "NumMultiply",
  NumpadDivide: "NumDivide",
  NumpadDecimal: "NumDecimal",
  // global-hotkey registers NumpadEnter as plain Enter (VK_RETURN); NumpadEqual maps to a
  // wrong VK on Windows, so it is left out (rejected as unsupported).
  NumpadEnter: "Enter",
};

function keyToken(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return `Num${code.slice(6)}`;
  if (/^F([1-9]|1\d|2[0-4])$/.test(code)) return code;
  return CODE_TOKENS[code] ?? null;
}

type Recorded = { acc: string } | { unsupported: string } | null;

/** Builds an accelerator ("Ctrl+Shift+V") from a key press; null while the combo is incomplete. */
function toAccelerator(e: KeyboardEvent): Recorded {
  if (MODIFIER_KEYS.has(e.key)) return null;
  const key = keyToken(e.code);
  if (!key) return { unsupported: e.code || e.key };
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Super");
  const isFunctionKey = /^F\d{1,2}$/.test(key);
  // A global shortcut needs Ctrl/Alt/Win (Shift alone would swallow normal typing).
  if (!isFunctionKey && !e.ctrlKey && !e.altKey && !e.metaKey) return null;
  return { acc: [...mods, key].join("+") };
}

interface Props {
  action: ShortcutAction;
  label: string;
  value: string;
  onChange: (value: string) => void;
  activeRecorder?: string | null;
  onActiveChange?: (owner: string, active: boolean) => void;
  onBackgroundError?: (error: unknown) => void;
}

export function ShortcutRecorder({ action, label, value, onChange, activeRecorder = null, onActiveChange, onBackgroundError }: Props) {
  const t = useT();
  const labelId = useId();
  const valueId = useId();
  const conflictId = useId();
  const conflict = shortcutConflict(value);
  const disabled = activeRecorder !== null && activeRecorder !== valueId;
  const [recording, setRecording] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const mounted = useRef(true);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onActiveRef = useRef(onActiveChange);
  onActiveRef.current = onActiveChange;
  const onBackgroundErrorRef = useRef(onBackgroundError);
  onBackgroundErrorRef.current = onBackgroundError;
  const recorder = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function requestPending(value: boolean) {
    pendingRef.current = value;
    if (mounted.current) setPending(value);
  }

  function reportError(err: unknown) {
    if (!mounted.current) {
      onBackgroundErrorRef.current?.(err);
      return;
    }
    const message = String(err);
    setError((previous) => previous && previous !== message ? `${previous}\n${message}` : message);
  }

  useEffect(() => {
    if (!recording) return;
    let disposed = false;
    let ready = false;
    let saving = false;
    requestPending(true);
    // Do not accept a key until native shortcuts have actually been suspended. The same
    // chain is awaited by cleanup, including a save already in progress when we unmount.
    let inFlight = settingsApi.shortcutsSuspend().then(() => {
      if (!disposed) {
        ready = true;
        requestPending(false);
      }
    }).catch((err) => {
      reportError(err);
      if (!disposed) setRecording(false);
    });
    const finish = () => setRecording(false);
    const onKey = (e: KeyboardEvent) => {
      if (!ready || disposed) return;
      if (isComposingKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (saving || pendingRef.current) return;
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        finish();
        return;
      }
      const rec = toAccelerator(e);
      if (!rec) return;
      if ("unsupported" in rec) {
        setError(t("settings.shortcutUnsupported", { key: rec.unsupported }));
        return;
      }
      saving = true;
      setError(null);
      requestPending(true);
      inFlight = settingsApi.shortcutSet(action, rec.acc).then((value) => {
        onChangeRef.current(value);
      }).catch(reportError).finally(() => {
        if (!disposed) finish();
      });
    };
    // Leaving the window (Alt+Tab, click elsewhere) cancels recording so shortcuts come back.
    const onBlur = () => {
      if (!saving) finish();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      disposed = true;
      ready = false;
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onBlur);
      requestPending(true);
      void inFlight.then(() => settingsApi.shortcutsResume()).catch(reportError).finally(() => {
        requestPending(false);
        onActiveRef.current?.(valueId, false);
      });
    };
  }, [recording, action]);

  const hasValue = value.trim().length > 0;

  return (
    <div className={styles.row} aria-busy={pending}>
      <div className={styles.rowLabel}>
        <span id={labelId}>{label}</span>
        {conflict && (
          <span className={styles.conflict} id={conflictId} role="note">
            <Icon name="warning" size={14} />
            <span>{t(conflict)}</span>
          </span>
        )}
      </div>
      <div className={styles.rowControl}>
        <button
          ref={recorder}
          type="button"
          id={valueId}
          aria-labelledby={`${labelId} ${valueId}`}
          aria-describedby={conflict ? conflictId : undefined}
          aria-pressed={recording}
          disabled={disabled || pending}
          className={`${styles.recorder} ${recording ? styles.recording : ""}`}
          onClick={() => {
            if (pendingRef.current || disabled) return;
            setError(null);
            if (!recording) onActiveRef.current?.(valueId, true);
            setRecording((r) => !r);
          }}
        >
          {recording
            ? t("settings.shortcutRecording")
            : hasValue
              ? acceleratorLabels(value).map((k, i) => <kbd key={i}>{k}</kbd>)
              : <span className={styles.shortcutUnset}>{t("settings.shortcutUnset")}</span>}
        </button>
        <button
          type="button"
          aria-label={`${label}: ${t("settings.shortcutClear")}`}
          disabled={disabled || recording || pending || !hasValue}
          className={styles.link}
          onClick={async () => {
            if (pendingRef.current || recording || disabled || !hasValue) return;
            // Clear stays disabled once nothing is set: focus moves to the recorder.
            recorder.current?.focus();
            requestPending(true);
            onActiveRef.current?.(valueId, true);
            setError(null);
            try {
              onChangeRef.current(await settingsApi.shortcutSet(action, ""));
            } catch (err) {
              reportError(err);
            } finally {
              requestPending(false);
              onActiveRef.current?.(valueId, false);
            }
          }}
        >
          {t("settings.shortcutClear")}
        </button>
        <button
          type="button"
          aria-label={`${label}: ${t("settings.shortcutDefault")}`}
          disabled={disabled || recording || pending}
          className={styles.link}
          onClick={async () => {
            if (pendingRef.current || recording || disabled) return;
            requestPending(true);
            onActiveRef.current?.(valueId, true);
            setError(null);
            try {
              onChangeRef.current(await settingsApi.shortcutReset(action));
            } catch (err) {
              reportError(err);
            } finally {
              requestPending(false);
              onActiveRef.current?.(valueId, false);
            }
          }}
        >
          {t("settings.shortcutDefault")}
        </button>
      </div>
      {error && <div className={styles.error} role="alert">{error}</div>}
    </div>
  );
}
