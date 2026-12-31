import { memo, useEffect, useRef, useState } from "react";
import { useT, type Key } from "../i18n";
import { blobUrl, type Clip, type Tag } from "../lib/api";
import { appName, byteSize, fileName, relativeTime } from "../lib/format";
import { Icon, type IconName } from "../lib/Icon";
import type { MenuPoint } from "./ContextMenu";
import styles from "./Flyout.module.css";

const KINDS: Record<Clip["kind"], { label: Key; icon: IconName }> = {
  text: { label: "clip.kind.text", icon: "text" },
  link: { label: "clip.kind.link", icon: "link" },
  email: { label: "clip.kind.email", icon: "email" },
  color: { label: "clip.kind.color", icon: "color" },
  code: { label: "clip.kind.code", icon: "code" },
  image: { label: "clip.kind.image", icon: "image" },
  files: { label: "clip.kind.files", icon: "file" },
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
  /** Same as Enter on the current card: paste into the previous window. */
  onPaste: (clip: Clip) => void;
  /** Double-click: put the clip on the clipboard without pasting it anywhere. */
  onCopy: (clip: Clip) => void;
  onPin: (clip: Clip) => void;
  /** Opens the tag popover beside the tag button, which also closes it. */
  onTag?: (clip: Clip, opener: HTMLElement) => void;
  onTagClick?: (tagId: number) => void;
  onDelete: (clip: Clip) => void;
  /** This card's More menu is open. */
  menuOpen?: boolean;
  /** Opens the card's menu: at the right click, or beside the More button, which also closes it. */
  onContextMenu: (clip: Clip, at: MenuPoint) => void;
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

/** The picture of an image or files clip. A gallery tile keeps one height around it. */
function Thumb({ hash, gallery }: { hash: string; gallery: boolean }) {
  const image = <img className={styles.thumb} src={blobUrl("thumb", hash)} alt="" draggable={false} />;
  return gallery ? <div className={styles.tile} data-thumb="">{image}</div> : image;
}

function Body({ clip, t, imageGallery }: { clip: Clip; t: T; imageGallery: boolean }) {
  const text = clip.preview ?? "";
  if (imageGallery && clip.kind === "files" && clip.blobHash) return <Thumb hash={clip.blobHash} gallery />;
  switch (clip.kind) {
    case "image":
      return clip.blobHash ? <Thumb hash={clip.blobHash} gallery={imageGallery} /> : null;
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

/** `full` names the card and fills the tooltip; gallery tiles only show `brief` (when and where). */
function meta(clip: Clip, t: T): { full: string; brief: string } {
  const when = relativeTime(clip.lastUsedAt);
  const app = clip.isCapture ? t("clip.capture") : appName(clip.sourceExe);
  const dimensions = (clip.kind === "image" || clip.kind === "files") && clip.width && clip.height
    ? `${clip.width}×${clip.height}` : null;
  const facts = [t(KINDS[clip.kind].label), dimensions, when, clip.kind === "image" ? byteSize(clip.byteSize) : null, app];
  return {
    full: facts.filter(Boolean).join(" · "),
    brief: [when, app].filter(Boolean).join(" · "),
  };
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
  onPaste,
  onCopy,
  onPin,
  onTag,
  onTagClick,
  onDelete,
  menuOpen = false,
  onContextMenu,
  onDragOut,
  onImageHover,
  onImageLeave,
}: Props) {
  const t = useT();
  const { full, brief } = meta(clip, t);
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
      aria-label={`${clip.pinned ? `${t("clip.pinnedLabel")} · ` : ""}${full} ${contentLabel}`}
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
        {selectionMode && <span className={styles.selectionCheck} aria-hidden="true">{checked && <Icon name="check" size={12} />}</span>}
        {clip.pinned && <span className={styles.pinMark}><Icon name="pin" size={12} filled /></span>}
        <Icon name={KINDS[clip.kind].icon} size={12} />
        {/* Keep a word boundary between metadata and the preview in text/name computation. */}
        <span className={styles.metaText} title={full}>{imageGallery ? brief : full}{" "}</span>
        {!selectionMode && (
          <div className={styles.actions} onMouseDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={styles.pasteBtn}
              disabled={busy}
              tabIndex={-1}
              aria-label={t("clip.paste")}
              title={t("clip.paste")}
              // The second click of a double-click must not paste a second time.
              onClick={(e) => { if (e.detail < 2) onPaste(clip); }}
            >
              <Icon name="paste" size={14} />
              <span className={styles.pasteLabel}>{t("menu.paste")}</span>
            </button>
            {/* Narrow cards drop the middle actions: the More menu has all of them. */}
            {onTag && (
              <button
                type="button"
                className={styles.extraAction}
                disabled={busy}
                tabIndex={-1}
                aria-label={t("clip.tags")}
                title={t("clip.tags")}
                onClick={(e) => {
                  // A double-click opens it and leaves it open.
                  if (e.detail > 1) return;
                  // The card becomes current: the popup is about it, and focus returns to the list.
                  onSelect(index);
                  onTag(clip, e.currentTarget);
                }}
              >
                <Icon name="tag" size={14} />
              </button>
            )}
            <button type="button" className={styles.extraAction} disabled={busy} tabIndex={-1} aria-label={clip.pinned ? t("clip.unpin") : t("clip.pin")} title={clip.pinned ? t("clip.unpin") : t("clip.pin")} onClick={() => onPin(clip)}>
              <Icon name={clip.pinned ? "unpin" : "pin"} size={14} />
            </button>
            <button type="button" className={`${styles.dangerBtn} ${styles.extraAction}`} disabled={busy} tabIndex={-1} aria-label={t("clip.delete")} title={t("clip.delete")} onClick={() => onDelete(clip)}>
              <Icon name="trash" size={14} />
            </button>
            <button
              type="button"
              disabled={busy}
              tabIndex={-1}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={t("clip.more")}
              title={t("clip.more")}
              onClick={(e) => {
                if (e.detail > 1) return;
                const rect = e.currentTarget.getBoundingClientRect();
                // The card becomes current, so the list has the focus again when the menu closes.
                onSelect(index);
                onContextMenu(clip, { clientX: rect.left, clientY: rect.bottom + 4, opener: e.currentTarget });
              }}
            >
              <Icon name="more" size={14} />
            </button>
          </div>
        )}
      </div>
      <Body clip={clip} t={t} imageGallery={imageGallery} />
      {tags && tags.length > 0 && (
        <div className={styles.cardTags}>
          {tags.slice(0, 3).map((tag) => (
            <button
              key={tag.id}
              type="button"
              tabIndex={-1}
              className={styles.cardTagPill}
              title={tag.name}
              // A tag filters; the rest of the row selects the card like any other part of it.
              onMouseDown={(e) => e.stopPropagation()}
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
    </div>
  );
});
