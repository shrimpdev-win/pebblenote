import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { api, blobUrl, type Clip, type ClipDetail, type Tag } from "../lib/api";
import { errorText } from "../lib/errors";
import { trapTab } from "../lib/focusTrap";
import { appName, byteSize, relativeTime } from "../lib/format";
import { Icon } from "../lib/Icon";
import { isComposingKey } from "../lib/keyboard";
import styles from "./Flyout.module.css";

interface Props {
  clip: Clip;
  tags: Tag[];
  onPaste: (clip: Clip) => void;
  onPastePlain: (clip: Clip) => void;
  onCopy: (clip: Clip) => void;
  onToggleTag: (clipId: number, tagId: number, assigned: boolean) => Promise<void>;
  onCreateAndAssign: (clipId: number, name: string) => Promise<void>;
  onClose: () => void;
}

/** Clip detail / large preview modal supporting tag assignment for every clip kind. */
export function ClipDetailModal({
  clip,
  tags,
  onPaste,
  onPastePlain,
  onCopy,
  onToggleTag,
  onCreateAndAssign,
  onClose,
}: Props) {
  const t = useT();
  const [detail, setDetail] = useState<ClipDetail | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const hasImage = !!clip.blobHash && (clip.kind === "image" || clip.kind === "files");

  useEffect(() => {
    let disposed = false;
    setDetail(null);
    if (!hasImage) {
      api.clipDetail(clip.id)
        .then((res) => { if (!disposed) setDetail(res); })
        .catch(() => { /* Fall back cleanly to clip.preview when unavailable. */ });
    }
    return () => { disposed = true; };
  }, [clip.id, hasImage]);

  /** Where the keys start: the text, or the dialog itself over a picture. */
  const focusContent = () => (bodyRef.current ?? dialogRef.current)?.focus({ preventScroll: true });

  // Focus starts on the content and returns to where it was when the dialog goes away.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    focusContent();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);

  // A control that disappears under the focus (a tag deleted elsewhere) must not drop it
  // behind the dialog. Runs after the effect above, so `previous` is never the dialog.
  useEffect(() => {
    if (document.activeElement === document.body) dialogRef.current?.focus({ preventScroll: true });
  });

  const activeTagIds = clip.tagIds ?? detail?.clip.tagIds ?? [];
  const fullText = detail?.fullText ?? clip.preview ?? "";
  const facts = [
    hasImage && clip.width && clip.height ? `${clip.width}×${clip.height}` : null,
    relativeTime(clip.lastUsedAt),
    clip.isCapture ? t("clip.capture") : appName(clip.sourceExe),
    clip.byteSize > 0 ? byteSize(clip.byteSize) : null,
  ].filter(Boolean);

  const toggle = async (tagId: number, assigned: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onToggleTag(clip.id, tagId, !assigned);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const addTag = async () => {
    const name = draft.trim();
    if (!name || busy) return;
    // The Add button disables itself while saving; the field keeps the focus.
    inputRef.current?.focus();
    setBusy(true);
    setError(null);
    try {
      await onCreateAndAssign(clip.id, name);
      setDraft("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isComposingKey(e.nativeEvent) || e.metaKey || e.altKey) return;
    trapTab(e, dialogRef.current);
    // On the dialog itself and its text, Enter pastes (Shift+Enter as plain text, as in the list)
    // and Space closes; a control takes these keys itself.
    const onContent = e.target === dialogRef.current || e.target === bodyRef.current;
    if (onContent && !e.ctrlKey && (e.key === "Enter" || (e.key === " " && !e.shiftKey))) {
      e.preventDefault();
      e.stopPropagation();
      // The held Space that opened the dialog repeats: it must not close it again.
      if (e.repeat) return;
      if (e.key === "Enter") (e.shiftKey ? onPastePlain : onPaste)(clip);
      onClose();
    } else if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "c") {
      // Selected text, in the field or in the preview, keeps the normal copy.
      const selected = e.target instanceof HTMLInputElement
        ? e.target.selectionStart !== e.target.selectionEnd
        : !!window.getSelection()?.toString();
      if (selected) return;
      e.preventDefault();
      e.stopPropagation();
      onCopy(clip);
    }
  };

  return (
    <div
      ref={dialogRef}
      className={styles.preview}
      role="dialog"
      aria-modal="true"
      aria-label={hasImage ? t("menu.preview") : t("menu.detail")}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className={`${styles.detailCard} ${hasImage ? styles.imageCard : ""}`}
        onMouseDown={(e) => {
          e.stopPropagation();
          const target = e.target as HTMLElement;
          // Controls, the text and scrollbars work as usual; any other click leaves the keys
          // on the content.
          if (target.closest("button, input") || bodyRef.current?.contains(target) || target.scrollHeight > target.clientHeight) return;
          e.preventDefault();
          focusContent();
        }}
      >
        <div className={styles.detailMeta}>
          <span>{facts.join(" · ")}</span>
          {hasImage && <span className={styles.detailHint}>{t("flyout.previewClose")}</span>}
        </div>
        {!hasImage && clip.sourceTitle && <div className={styles.detailSource}>{clip.sourceTitle}</div>}
        {hasImage ? (
          // The box takes the picture's shape and shrinks when the window has no room for it.
          <div className={styles.detailImage} style={clip.width && clip.height ? { aspectRatio: `${clip.width} / ${clip.height}` } : undefined}>
            <img src={blobUrl("preview", clip.blobHash!)} alt="" />
          </div>
        ) : (
          <div ref={bodyRef} className={styles.detailBody} tabIndex={0}>
            {clip.kind === "code" ? (
              <pre className={styles.detailCode}>{fullText}</pre>
            ) : clip.kind === "color" ? (
              <div className={styles.detailText}>
                <span className={styles.swatch} style={{ background: fullText.trim() }} />
                {fullText.trim()}
              </div>
            ) : (
              <div className={`${styles.detailText} ${clip.kind === "link" ? styles.link : ""}`}>{fullText}</div>
            )}
          </div>
        )}
        <div className={styles.detailTagsLabel}>{t("tags.label")}</div>
        {tags.length > 0 && (
          <div className={styles.detailTagChips}>
            {tags.map((tag) => {
              const assigned = activeTagIds.includes(tag.id);
              return (
                <button
                  key={tag.id}
                  type="button"
                  aria-pressed={assigned}
                  // Not `disabled`: the chip keeps keyboard focus while the change is saved.
                  aria-disabled={busy || undefined}
                  className={`${styles.detailTagChip} ${assigned ? styles.detailTagChipOn : ""}`}
                  onClick={() => void toggle(tag.id, assigned)}
                >
                  <span className={styles.tagDot} style={{ background: tag.color }} aria-hidden="true" />
                  <span>{tag.name}</span>
                  {assigned && <Icon name="check" size={12} />}
                </button>
              );
            })}
          </div>
        )}
        {error && <div className={styles.tagPopoverError} role="alert">{error}</div>}
        <div className={styles.detailTagAdd}>
          <input
            ref={inputRef}
            type="text"
            value={draft}
            maxLength={40}
            placeholder={t("tags.quickAddPlaceholder")}
            aria-label={t("tags.quickAddPlaceholder")}
            onChange={(e) => { setError(null); setDraft(e.target.value); }}
            onKeyDown={(e) => {
              if (!isComposingKey(e.nativeEvent) && e.key === "Enter") { e.preventDefault(); void addTag(); }
            }}
          />
          <button type="button" disabled={busy || !draft.trim()} onClick={() => void addTag()}>
            {t("common.add")}
          </button>
        </div>
        <div className={styles.detailActions}>
          <button type="button" className={styles.dialogButton} onClick={onClose}>{t("flyout.close")}</button>
          <button type="button" className={styles.dialogButton} onClick={() => onCopy(clip)}>{t("menu.copy")}</button>
          <button type="button" className={styles.dialogPrimary} onClick={() => { onPaste(clip); onClose(); }}>{t("menu.paste")}</button>
        </div>
      </div>
    </div>
  );
}
