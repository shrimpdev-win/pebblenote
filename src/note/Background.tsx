import type { Key } from "../i18n";
import { blobUrl, type Note, type NoteBackground } from "../lib/api";
import styles from "./Note.module.css";

export const BG_POSITIONS: { key: Key; pos: number }[] = [
  { key: "note.bg.top", pos: 0 },
  { key: "note.bg.center", pos: 50 },
  { key: "note.bg.bottom", pos: 100 },
];

export function effectiveBackground(note: Note | null): NoteBackground | null {
  if (note?.bgHash) {
    return { hash: note.bgHash, tint: note.bgTint, blur: note.bgBlur, pos: note.bgPos };
  }
  return null;
}

export function backgroundOpacity(note: Note | null): number {
  if (note?.bgTransparent) return 0;
  return Math.max(0, Math.min(100, note?.bgOpacity ?? 100));
}

/**
 * Paper opacity is independent of the image and its existing colour-tint/clarity layer.
 * Text and editing controls are siblings, so they remain visible even at zero paper opacity.
 */
export function BackgroundLayer({ note, opacity }: { note: Note | null; opacity: number }) {
  const bg = effectiveBackground(note);
  if (!bg && (opacity === 0 || opacity === 100)) return null;
  return (
    <div className={styles.bgLayer} aria-hidden>
      <div className={styles.bgPaper} style={{ opacity: opacity / 100 }} />
      {bg && <>
      <div
        className={`${styles.bgImage} ${bg.blur ? styles.bgBlur : ""}`}
        style={{ backgroundImage: `url("${blobUrl("preview", bg.hash)}")`, backgroundPosition: `50% ${bg.pos}%` }}
      />
      <div className={styles.bgTint} style={{ opacity: bg.tint / 100 }} />
      </>}
    </div>
  );
}
