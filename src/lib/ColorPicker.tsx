import { useEffect, useId, useRef, useState } from "react";
import { useT } from "../i18n";
import { normalizeHex } from "./colors";
import styles from "./ColorPicker.module.css";

interface Props {
  label: string;
  value: string;
  disabled?: boolean;
  onCommit: (color: `#${string}`) => void | Promise<unknown>;
  onReset?: () => void | Promise<unknown>;
}

/** Picking/typing previews locally; Apply commits once, preserving failed drafts. */
export function ColorPicker({ label, value, disabled = false, onCommit, onReset }: Props) {
  const t = useT();
  const id = useId();
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working = useRef(false);
  useEffect(() => { setDraft(value); setError(null); }, [value]);
  const color = normalizeHex(draft);
  const locked = disabled || busy;
  const commit = async (reset = false) => {
    if (locked || working.current || (!reset && !color)) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      if (reset) await onReset?.();
      else { await onCommit(color!); setDraft(color!); }
    } catch (reason) {
      setError(String(reason));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  return (
    <div className={styles.root} role="group" aria-labelledby={`${id}-label`} aria-busy={busy}>
      <label id={`${id}-label`} htmlFor={`${id}-hex`}>{label}</label>
      <div className={styles.controls}>
        <input
          className={styles.swatch}
          type="color"
          aria-label={t("color.pick", { label })}
          value={color ?? normalizeHex(value) ?? "#FFFFFF"}
          disabled={locked}
          onChange={(event) => { setDraft(event.target.value.toUpperCase()); setError(null); }}
        />
        <input
          id={`${id}-hex`}
          className={styles.hex}
          type="text"
          value={draft}
          placeholder="#RRGGBB"
          maxLength={7}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={!color}
          aria-describedby={!color ? `${id}-invalid` : undefined}
          disabled={locked}
          onChange={(event) => { setDraft(event.target.value); setError(null); }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault(); event.stopPropagation(); void commit();
            }
          }}
        />
        <button type="button" disabled={locked || !color} onClick={() => void commit()}>{t("color.apply")}</button>
        {onReset && <button type="button" disabled={locked} onClick={() => void commit(true)}>{t("color.reset")}</button>}
      </div>
      {!color && <small id={`${id}-invalid`} className={styles.error}>{t("color.invalid")}</small>}
      {error && <small className={styles.error} role="alert">{error}</small>}
    </div>
  );
}
