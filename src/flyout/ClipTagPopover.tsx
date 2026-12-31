import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import type { Clip, Tag } from "../lib/api";
import { errorText } from "../lib/errors";
import { Icon } from "../lib/Icon";
import { isComposingKey } from "../lib/keyboard";
import { uiZoom } from "../lib/theme";
import { beside, type Placement } from "./ContextMenu";
import styles from "./Flyout.module.css";

interface Props {
  x: number;
  y: number;
  /** The button that opened it: the popover stays beside that button instead of at `x`, `y`. */
  opener?: HTMLElement;
  clips: Clip[];
  tags: Tag[];
  onToggleTag: (clipIds: number[], tagId: number, assigned: boolean) => Promise<void>;
  onCreateAndAssign: (clipIds: number[], name: string) => Promise<void>;
  onClose: () => void;
}

/** Compact anchored tag-assignment popover triggered from right-click menu, card hover button, or bulk selection. */
export function ClipTagPopover({ x, y, opener, clips, tags, onToggleTag, onCreateAndAssign, onClose }: Props) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [place, setPlace] = useState<Placement>({ left: x, top: y });
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const zoom = uiZoom();
  const maxWidth = Math.max(160, window.innerWidth / zoom - 12);
  const maxHeight = Math.max(120, window.innerHeight / zoom - 12);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (opener) {
      setPlace(beside(opener.getBoundingClientRect(), el));
      return;
    }
    const z = uiZoom();
    const vw = window.innerWidth / z;
    const vh = window.innerHeight / z;
    const left = Math.max(6, Math.min(x / z, vw - el.offsetWidth - 6));
    const top = Math.max(6, Math.min(y / z, vh - el.offsetHeight - 6));
    setPlace({ left, top });
  }, [x, y, opener, tags.length]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>("button, input");
    first?.focus();
    const closeOutside = (e: Event) => {
      // A press on the opening button toggles the popover itself; closing here would reopen it.
      if (e.target instanceof Node && (ref.current?.contains(e.target) || opener?.contains(e.target))) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", closeOutside, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", closeOutside, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("keydown", onKey, true);
      if (previous?.isConnected) previous.focus();
    };
  }, [onClose, opener]);

  const clipIds = clips.map((c) => c.id);

  const toggle = async (tagId: number, currentlyAll: boolean) => {
    if (busy || clipIds.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await onToggleTag(clipIds, tagId, !currentlyAll);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const createAndAssign = async () => {
    const name = draft.trim();
    if (!name || busy || clipIds.length === 0) return;
    // The add button disables itself while saving; the field keeps the focus.
    inputRef.current?.focus();
    setBusy(true);
    setError(null);
    try {
      await onCreateAndAssign(clipIds, name);
      setDraft("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      ref={ref}
      className={styles.tagPopover}
      style={{ left: place.left, top: place.top, width: place.width, maxWidth: Math.min(228, maxWidth), maxHeight: place.maxHeight ?? maxHeight }}
      role="dialog"
      aria-label={t("tags.assignTitle")}
      onKeyDown={(e) => { if (e.key !== "Escape") e.stopPropagation(); }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className={styles.tagPopoverList}>
        {tags.length === 0 ? (
          <div className={styles.tagPopoverEmpty}>{t("tags.popoverEmpty")}</div>
        ) : (
          tags.map((tag) => {
            const allHave = clips.length > 0 && clips.every((c) => c.tagIds?.includes(tag.id));
            const someHave = clips.some((c) => c.tagIds?.includes(tag.id));
            return (
              <button
                key={tag.id}
                type="button"
                role="checkbox"
                aria-checked={allHave ? "true" : someHave ? "mixed" : "false"}
                className={`${styles.tagPopoverRow} ${allHave ? styles.tagPopoverRowOn : ""}`}
                // Not `disabled`: the row keeps keyboard focus while the change is saved.
                aria-disabled={busy || undefined}
                // The second click of a double-click opened the popover, not chose from it.
                onClick={(e) => { if (e.detail < 2) void toggle(tag.id, allHave); }}
              >
                <span className={`${styles.tagPopoverCheck} ${allHave ? styles.tagPopoverCheckOn : ""}`} aria-hidden="true">
                  {allHave ? <Icon name="check" size={12} /> : someHave ? <Icon name="minus" size={12} /> : null}
                </span>
                <span className={styles.tagDot} style={{ background: tag.color }} aria-hidden="true" />
                <span className={styles.tagPopoverName}>{tag.name}</span>
              </button>
            );
          })
        )}
      </div>
      {error && <div className={styles.tagPopoverError} role="alert">{error}</div>}
      <div className={styles.tagPopoverAdd}>
        <input
          ref={inputRef}
          type="text"
          value={draft}
          maxLength={40}
          placeholder={t("tags.quickAddPlaceholder")}
          aria-label={t("tags.quickAddPlaceholder")}
          onChange={(e) => { setError(null); setDraft(e.target.value); }}
          onKeyDown={(e) => {
            if (isComposingKey(e.nativeEvent)) return;
            if (e.key === "Enter") { e.preventDefault(); void createAndAssign(); }
          }}
        />
        <button type="button" aria-label={t("common.add")} title={t("common.add")} disabled={busy || !draft.trim()} onClick={() => void createAndAssign()}>
          <Icon name="plus" size={14} />
        </button>
      </div>
    </div>
  );
}
