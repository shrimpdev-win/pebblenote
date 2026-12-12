import { useEffect, useId, useRef, useState } from "react";
import styles from "./BackgroundClarity.module.css";

/** Keep a drag local until release so a pending save cannot disable the range mid-gesture. */
export function BackgroundClarity({
  value,
  label,
  disabled = false,
  className = "",
  ends,
  onCommit,
}: {
  value: number;
  label: string;
  disabled?: boolean;
  className?: string;
  /** Words shown at the two ends of the track, e.g. "lighter" and "stronger". */
  ends?: [string, string];
  onCommit: (value: number) => Promise<unknown>;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const draftRef = useRef(value);
  const dragging = useRef(false);
  const committing = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (dragging.current || saving) return;
    draftRef.current = value;
    setDraft(value);
    // Native disabled fields lose focus. Keep consecutive keyboard adjustments working,
    // but never take focus back after Tab or a click on another control.
    if (!disabled && restoreFocus.current) {
      if (document.activeElement === document.body) input.current?.focus();
      restoreFocus.current = false;
    }
  }, [value, disabled, saving]);

  const commit = async () => {
    if (disabled || committing.current || draftRef.current === value) return;
    restoreFocus.current = document.activeElement === input.current;
    committing.current = true;
    setSaving(true);
    try {
      await onCommit(draftRef.current);
    } finally {
      committing.current = false;
      setSaving(false);
    }
  };
  const percentage = `${draft}%`;
  const range = (
    <input
      ref={input}
      id={id}
      className={styles.range}
      type="range"
      min={0}
      max={100}
      step={1}
      value={draft}
      aria-valuetext={percentage}
      disabled={disabled || saving}
      onChange={(event) => {
        const next = event.currentTarget.valueAsNumber;
        draftRef.current = next;
        setDraft(next);
      }}
      onPointerDown={(event) => {
        dragging.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerUp={() => {
        dragging.current = false;
        void commit();
      }}
      onPointerCancel={() => {
        dragging.current = false;
        draftRef.current = value;
        setDraft(value);
      }}
      onKeyUp={() => void commit()}
      onBlur={() => {
        dragging.current = false;
        void commit();
      }}
    />
  );

  return (
    <div className={`${styles.control} ${className}`}>
      <div className={styles.caption}>
        <label htmlFor={id}>{label}</label>
        <output htmlFor={id} aria-hidden="true">{percentage}</output>
      </div>
      {ends ? <div className={styles.track}><span aria-hidden="true">{ends[0]}</span>{range}<span aria-hidden="true">{ends[1]}</span></div> : range}
    </div>
  );
}
