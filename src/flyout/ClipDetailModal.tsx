import { useEffect, useState, type RefObject } from "react";
import { useT } from "../i18n";
import { api, blobUrl, type Clip, type ClipDetail, type Tag } from "../lib/api";
import { errorText } from "../lib/errors";
import { appName, byteSize, relativeTime } from "../lib/format";
import { isComposingKey } from "../lib/keyboard";
import styles from "./Flyout.module.css";

interface Props {
  clip: Clip;
  tags: Tag[];
  closeRef: RefObject<HTMLButtonElement | null>;
  onCopy: (clip: Clip) => void;
  onToggleTag: (clipId: number, tagId: number, assigned: boolean) => Promise<void>;
  onCreateAndAssign: (clipId: number, name: string) => Promise<void>;
  onClose: () => void;
}

/** Clip detail / large preview modal supporting tag assignment for every clip kind. */
export function ClipDetailModal({
  clip,
  tags,
  closeRef,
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

  const activeTagIds = clip.tagIds ?? detail?.clip.tagIds ?? [];
  const fullText = detail?.fullText ?? clip.preview ?? "";
  const sourceLabel = clip.isCapture ? t("clip.capture") : appName(clip.sourceExe);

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

  const tagSection = (
    <div className={styles.detailTags} onMouseDown={(e) => e.stopPropagation()}>
      <div className={styles.detailTagsLabel}>{t("tags.label")}</div>
      <div className={styles.detailTagChips}>
        {tags.map((tag) => {
          const assigned = activeTagIds.includes(tag.id);
          return (
            <button
              key={tag.id}
              type="button"
              aria-pressed={assigned}
              disabled={busy}
              className={`${styles.detailTagChip} ${assigned ? styles.detailTagChipOn : ""}`}
              onClick={() => void toggle(tag.id, assigned)}
            >
              <span className={styles.tagDot} style={{ background: tag.color }} aria-hidden="true" />
              <span>{tag.name}</span>
              {assigned && <span aria-hidden="true">✓</span>}
            </button>
          );
        })}
      </div>
      {error && <div className={styles.tagPopoverError} role="alert">{error}</div>}
      <div className={styles.detailTagAdd}>
        <input
          type="text"
          value={draft}
          maxLength={40}
          placeholder={t("tags.quickAddPlaceholder")}
          aria-label={t("tags.quickAddPlaceholder")}
          onChange={(e) => { setError(null); setDraft(e.target.value); }}
          onKeyDown={(e) => {
            if (isComposingKey(e.nativeEvent)) return;
            if (e.key === "Escape") return;
            e.stopPropagation();
            if (e.key === "Enter") { e.preventDefault(); void addTag(); }
          }}
        />
        <button type="button" disabled={busy || !draft.trim()} onClick={() => void addTag()}>
          {t("common.add")}
        </button>
      </div>
    </div>
  );

  if (hasImage) {
    return (
      <div
        className={styles.preview}
        role="dialog"
        aria-modal="true"
        aria-label={t("menu.preview")}
        onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      >
        <img src={blobUrl("preview", clip.blobHash!)} alt="" />
        <div className={styles.previewMeta}>
          {clip.width}×{clip.height} · {t("flyout.previewClose")}
        </div>
        <div className={styles.previewTagCard}>{tagSection}</div>
        <button ref={closeRef} type="button" onClick={onClose}>{t("flyout.close")}</button>
      </div>
    );
  }

  return (
    <div
      className={styles.preview}
      role="dialog"
      aria-modal="true"
      aria-label={t("menu.detail")}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className={styles.detailCard} onMouseDown={(e) => e.stopPropagation()}>
        <div className={styles.detailMeta}>
          <span>{relativeTime(clip.lastUsedAt)}</span>
          {sourceLabel && <span>· {sourceLabel}</span>}
          {clip.byteSize > 0 && <span>· {byteSize(clip.byteSize)}</span>}
        </div>
        {clip.sourceTitle && <div className={styles.detailSource}>{clip.sourceTitle}</div>}
        <div className={styles.detailBody}>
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
        {tagSection}
        <div className={styles.detailActions}>
          <button type="button" onClick={() => onCopy(clip)}>{t("menu.copy")}</button>
          <button ref={closeRef} type="button" onClick={onClose}>{t("flyout.close")}</button>
        </div>
      </div>
    </div>
  );
}
