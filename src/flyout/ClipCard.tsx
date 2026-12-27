import { memo, useEffect, useRef, useState } from "react";
import { useT, type Key } from "../i18n";
import { TrashIcon } from "../lib/TrashIcon";
import { blobUrl, type Clip, type Tag } from "../lib/api";
import { appName, byteSize, fileName, relativeTime } from "../lib/format";
import styles from "./Flyout.module.css";
import { IconLabel, plainLabel } from "../lib/IconLabel";

const KIND_LABEL: Record<Clip["kind"], Key> = {
  text: "clip.kind.text",
  link: "clip.kind.link",
  email: "clip.kind.email",
  color: "clip.kind.color",
  code: "clip.kind.code",
  image: "clip.kind.image",
  files: "clip.kind.files",
};

interface Props {
  clip: Clip;
  tags?: Tag[];
  imageGallery?: boolean;
  index: number;
  selected: boolean;
  selectionMode?: boolean;
  checked?: boolean;
  busy?: boolean;
  onSelect: (index: number, event?: React.MouseEvent) => void;
  /** Double-click: put the clip on the clipboard without pasting it anywhere. */
  onCopy: (clip: Clip) => void;
  onPin: (clip: Clip) => void;
  onTag?: (clip: Clip, anchor: { x: number; y: number }) => void;
  onTagClick?: (tagId: number) => void;
  onDelete: (clip: Clip) => void;
  onContextMenu: (clip: Clip, e: React.MouseEvent) => void;
  /** A drag that ended (anywhere); the backend checks whether the cursor left the flyout. */
  onDragOut: (clip: Clip) => void;
  onImageHover: (clip: Clip, event: React.PointerEvent<HTMLDivElement>) => void;
  onImageLeave: () => void;
}

/** Screen pixels the pointer must travel before a press becomes a drag. */
const DRAG_THRESHOLD = 8;

type T = ReturnType<typeof useT>;

function fileSummary(text: string, t: T): string {
  const files = text.split("\n").filter(Boolean);
  return fileName(files[0] ?? "") + (files.length > 1 ? t("clip.moreFiles", { n: files.length - 1 }) : "");
}

function Body({ clip, t, imageGallery }: { clip: Clip; t: T; imageGallery: boolean }) {
  const text = clip.preview ?? "";
  if (imageGallery && clip.kind === "files" && clip.blobHash) {
    return <img className={styles.thumb} src={blobUrl("thumb", clip.blobHash)} alt="" draggable={false} />;
  }
  switch (clip.kind) {
    case "image":
      return clip.blobHash ? <img className={styles.thumb} src={blobUrl("thumb", clip.blobHash)} alt="" draggable={false} /> : null;
    case "files": {
      const files = text.split("\n").filter(Boolean);
      return (
        <div className={styles.files}>
          {clip.blobHash && <img className={styles.thumbSmall} src={blobUrl("thumb", clip.blobHash)} alt="" draggable={false} />}
          <div className={styles.txt}>
            {fileName(files[0] ?? "")}
            {files.length > 1 && <span className={styles.more}>{t("clip.moreFiles", { n: files.length - 1 })}</span>}
          </div>
        </div>
      );
    }
    case "link":
      return <div className={`${styles.txt} ${styles.link}`}>{text}</div>;
    case "code":
      return <code className={styles.code}>{text}</code>;
    case "color":
      return (
        <div className={styles.txt}>
          <span className={styles.swatch} style={{ background: text.trim() }} />
          {text.trim()}
        </div>
      );
    default:
      return <div className={styles.txt}>{text}</div>;
  }
}

function meta(clip: Clip, t: T): string {
  const parts = [t(KIND_LABEL[clip.kind])];
  if ((clip.kind === "image" || clip.kind === "files") && clip.width && clip.height) {
    parts.push(`${clip.width}×${clip.height}`);
  }
  parts.push(relativeTime(clip.lastUsedAt));
  if (clip.kind === "image") parts.push(byteSize(clip.byteSize));
  const app = clip.isCapture ? t("clip.capture") : appName(clip.sourceExe);
  if (app) parts.push(app);
  return parts.join(" · ");
}

export const ClipCard = memo(function ClipCard({
  clip,
  tags,
  imageGallery = false,
  index,
  selected,
  selectionMode = false,
  checked = false,
  busy = false,
  onSelect,
  onCopy,
  onPin,
  onTag,
  onTagClick,
  onDelete,
  onContextMenu,
  onDragOut,
  onImageHover,
  onImageLeave,
}: Props) {
  const t = useT();
  const metadata = meta(clip, t);
  const contentLabel = clip.kind === "files" ? fileSummary(clip.preview ?? "", t) : clip.preview ?? "";
  const ref = useRef<HTMLDivElement>(null);
  // Pointer drag (not HTML5 DnD, which would hand text to the drop target): the pointer is
  // captured so the release is seen even outside the window (PRD F3-11).
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const moved = drag.current?.moved;
    drag.current = null;
    setDragging(false);
    return moved;
  };
  return (
    <div
      ref={ref}
      id={`clip-${clip.id}`}
      role="option"
      aria-selected={selectionMode ? checked : selected}
      aria-label={`${clip.pinned ? `${t("clip.pinnedLabel")} · ` : ""}${plainLabel(metadata)} ${contentLabel}`}
      aria-description={clip.kind === "files" ? clip.preview ?? undefined : undefined}
      className={`${styles.item} ${selected ? styles.sel : ""} ${checked ? styles.checked : ""} ${dragging ? styles.dragging : ""}`}
      onDragStart={(e) => e.preventDefault()}
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest("button")) e.preventDefault();
        onSelect(index, e);
      }}
      onPointerDown={(e) => {
        if (selectionMode || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0 || e.pointerType === "touch" || (e.target as HTMLElement).closest("button")) return;
        drag.current = { x: e.screenX, y: e.screenY, moved: false };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        onImageHover(clip, e);
        const d = drag.current;
        if (!d || d.moved || Math.hypot(e.screenX - d.x, e.screenY - d.y) < DRAG_THRESHOLD) return;
        d.moved = true;
        setDragging(true);
      }}
      onPointerOver={(e) => onImageHover(clip, e)}
      onPointerLeave={onImageLeave}
      onPointerUp={(e) => {
        if (endDrag(e)) onDragOut(clip);
      }}
      onPointerCancel={endDrag}
      onDoubleClick={(e) => {
        if (!busy && !selectionMode && !e.ctrlKey && !e.metaKey && !e.shiftKey && !(e.target as HTMLElement).closest("button")) onCopy(clip);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onSelect(index);
        onContextMenu(clip, e);
      }}
      title={clip.sourceTitle ?? undefined}
    >
      <div className={styles.meta}>
        {selectionMode && <span className={styles.selectionCheck} aria-hidden="true">{checked ? "✓" : ""}</span>}
        {/* Keep a word boundary between metadata and the preview in text/name computation. */}
        <span className={styles.metaText} title={metadata}><IconLabel text={metadata} />{" "}</span>
        {clip.pinned && <span className={styles.pinMark} aria-hidden="true">📌</span>}
      </div>
      <Body clip={clip} t={t} imageGallery={imageGallery} />
      {tags && tags.length > 0 && (
        <div className={styles.cardTags} onMouseDown={(e) => e.stopPropagation()}>
          {tags.slice(0, 3).map((tag) => (
            <button
              key={tag.id}
              type="button"
              tabIndex={-1}
              className={styles.cardTagPill}
              title={tag.name}
              onClick={(e) => {
                e.stopPropagation();
                onTagClick?.(tag.id);
              }}
            >
              <span className={styles.tagDot} style={{ background: tag.color }} aria-hidden="true" />
              <span>{tag.name}</span>
            </button>
          ))}
          {tags.length > 3 && <span className={styles.cardTagMore}>+{tags.length - 3}</span>}
        </div>
      )}
      <div className={styles.actions} onMouseDown={(e) => e.stopPropagation()}>
        {onTag && (
          <button
            type="button"
            disabled={busy}
            tabIndex={-1}
            aria-label={t("clip.tags")}
            title={t("clip.tags")}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              onTag(clip, { x: rect.left, y: rect.bottom + 4 });
            }}
          >
            <svg aria-hidden="true" focusable="false" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2H2v10l9.29 9.29a1 1 0 0 0 1.41 0l6.59-6.59a1 1 0 0 0 0-1.41Z" />
              <circle cx="7" cy="7" r="1.5" fill="currentColor" stroke="none" />
            </svg>
          </button>
        )}
        <button type="button" disabled={busy} tabIndex={-1} aria-label={clip.pinned ? t("clip.unpin") : t("clip.pin")} title={clip.pinned ? t("clip.unpin") : t("clip.pin")} onClick={() => onPin(clip)}>
          {clip.pinned ? "📍" : "📌"}
        </button>
        <button type="button" disabled={busy} tabIndex={-1} aria-label={t("clip.delete")} title={t("clip.delete")} onClick={() => onDelete(clip)}>
          <TrashIcon />
        </button>
      </div>
    </div>
  );
});
