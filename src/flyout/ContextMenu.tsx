import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../i18n";
import type { Clip } from "../lib/api";
import { uiZoom } from "../lib/theme";
import { isComposingKey } from "../lib/keyboard";
import { validateSourceExe } from "../lib/exclusions";
import styles from "./Flyout.module.css";

export interface MenuItem {
  label: string;
  shortcut?: string;
  danger?: boolean;
  run: () => void;
}

export type MenuEntry = MenuItem | "separator";

/** Where a menu opens: at the pointer, or beside the button that opened it. */
export interface MenuPoint {
  clientX: number;
  clientY: number;
  opener?: HTMLElement;
}

interface Props {
  x: number;
  y: number;
  opener?: HTMLElement;
  items: MenuEntry[];
  onClose: () => void;
}

/** Space kept from the window edges and from the opening button (CSS px). */
const GAP = 4;
/** A menu beside its button narrows down to this before it would rather scroll above or below. */
const MIN_SIDE_WIDTH = 150;
/** Windows this short (CSS px) get tighter rows, so Delete is reached without scrolling. */
const SHORT_WINDOW = 420;

export interface Placement {
  left: number;
  top: number;
  width?: number;
  maxHeight?: number;
}

/** Below the button if the menu fits there, else above, else beside it: it never covers the button. */
export function beside(button: DOMRect, menu: HTMLElement): Placement {
  const zoom = uiZoom();
  const vw = window.innerWidth / zoom;
  const vh = window.innerHeight / zoom;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const top = button.top / zoom;
  const bottom = button.bottom / zoom;
  const left = button.left / zoom;
  const right = button.right / zoom;
  const across = Math.max(GAP, Math.min(left, vw - width - GAP));
  if (bottom + GAP + height <= vh - GAP) return { left: across, top: bottom + GAP };
  if (top - GAP - height >= GAP) return { left: across, top: top - GAP - height };
  const down = Math.max(GAP, Math.min(top, vh - height - GAP));
  const least = Math.min(width, MIN_SIDE_WIDTH);
  const before = left - 2 * GAP;
  const after = vw - right - 2 * GAP;
  if (before >= least || after >= least) {
    const onLeft = before >= least;
    const room = Math.min(width, onLeft ? before : after);
    return {
      left: onLeft ? left - GAP - room : right + GAP,
      top: down,
      width: room < width ? room : undefined,
      maxHeight: vh - down - GAP,
    };
  }
  // No side is wide enough: the roomier of below and above, scrolling.
  return vh - bottom >= top
    ? { left: across, top: bottom + GAP, maxHeight: vh - bottom - 2 * GAP }
    : { left: across, top: GAP, maxHeight: top - 2 * GAP };
}

/** App-specific menu of a card: at the cursor for a right click, beside its More button otherwise. */
export function ContextMenu({ x, y, opener, items, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<Placement>({ left: x, top: y });
  const zoom = uiZoom();
  const maxWidth = Math.max(0, window.innerWidth / zoom - 8);
  const maxHeight = Math.max(0, window.innerHeight / zoom - 8);
  const short = window.innerHeight / zoom <= SHORT_WINDOW;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // With the root `zoom` (text size setting), CSS `left`/`top` and `offsetWidth`/`offsetHeight`
    // are in zoomed CSS coordinates while client rects, `x`/`y` and `innerWidth` are not.
    if (opener) {
      setPlace(beside(opener.getBoundingClientRect(), el));
      return;
    }
    const zoom = uiZoom();
    const vw = window.innerWidth / zoom;
    const vh = window.innerHeight / zoom;
    const left = Math.max(GAP, Math.min(x / zoom, vw - el.offsetWidth - GAP));
    const top = Math.max(GAP, Math.min(y / zoom, vh - el.offsetHeight - GAP));
    setPlace({ left, top });
  }, [x, y, opener]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const close = (e: Event) => {
      if (e.target instanceof Node) {
        // A press on the opening button toggles the menu itself; closing here would reopen it.
        if (ref.current?.contains(e.target) || (e.type === "pointerdown" && opener?.contains(e.target))) return;
      }
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (["ArrowDown", "ArrowUp", "Home", "End", "Tab"].includes(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const backward = e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey);
        const index = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : (current + (backward ? buttons.length - 1 : 1)) % buttons.length;
        buttons[index]?.focus();
      }
    };
    // Resize handles use pointerdown and prevent the compatibility mousedown.
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", onClose);
    window.addEventListener("wheel", close, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("wheel", close, true);
      window.removeEventListener("keydown", onKey, true);
      if (previous?.isConnected) previous.focus();
    };
  }, [onClose, opener]);

  return (
    <div
      ref={ref}
      className={`${styles.menu} ${short ? styles.menuShort : ""} ${place.width ? styles.menuNarrow : ""}`}
      style={{
        left: place.left,
        top: place.top,
        minWidth: place.width ?? Math.min(200, maxWidth),
        maxWidth: place.width ?? maxWidth,
        maxHeight: place.maxHeight ?? maxHeight,
      }}
      role="menu"
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item, i) =>
        item === "separator" ? (
          <div key={`sep-${i}`} className={styles.menuSep} />
        ) : (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            className={item.danger ? styles.menuDanger : ""}
            onPointerMove={(e) => { if ((e.movementX || e.movementY) && document.activeElement !== e.currentTarget) e.currentTarget.focus(); }}
            onClick={(e) => {
              // The second click of a double-click opened the menu, not chose from it.
              if (e.detail > 1) return;
              onClose();
              item.run();
            }}
          >
            <span>{item.label}</span>
            {item.shortcut && <kbd>{item.shortcut}</kbd>}
          </button>
        ),
      )}
    </div>
  );
}

export interface ClipActions {
  paste: () => void;
  pastePlain: () => void;
  copy: () => void;
  copyPath: () => void;
  copyImageText: () => void;
  togglePin: () => void;
  manageTags: () => void;
  toNote: () => void;
  preview: () => void;
  saveFile: () => void;
  pasteAsFile: () => void;
  openLink: () => void;
  excludeApp: () => void;
  remove: () => void;
}

export function clipMenu(clip: Clip, a: ClipActions): MenuEntry[] {
  const isImage = clip.kind === "image" && !!clip.blobHash;
  const hasPreview = !!clip.blobHash && (clip.kind === "image" || clip.kind === "files");
  const canExcludeApp = validateSourceExe(clip.sourceExe) !== null;
  const entries: MenuEntry[] = [
    { label: t("menu.paste"), shortcut: "Enter", run: a.paste },
  ];
  if (clip.hasHtml) entries.push({ label: t("menu.pastePlain"), shortcut: "Shift+Enter", run: a.pastePlain });
  entries.push({ label: t("menu.copy"), shortcut: "Ctrl+C", run: a.copy });
  // Text Windows OCR reads in the picture (PRD-0.2 G-01).
  if (hasPreview) entries.push({ label: t("menu.copyImageText"), run: a.copyImageText });
  if (isImage) entries.push({ label: t("menu.copyPath"), run: a.copyPath });
  if (isImage) entries.push({ label: t("menu.pasteAsFile"), run: a.pasteAsFile });
  if (clip.kind === "link") entries.push({ label: t("menu.openLink"), run: a.openLink });
  entries.push("separator");
  entries.push({ label: clip.pinned ? t("menu.unpin") : t("menu.pin"), shortcut: "Ctrl+P", run: a.togglePin });
  entries.push({ label: t("menu.tags"), run: a.manageTags });
  entries.push({ label: t("menu.toNote"), shortcut: "Ctrl+M", run: a.toNote });
  entries.push({ label: hasPreview ? t("menu.preview") : t("menu.detail"), shortcut: "Space", run: a.preview });
  if (isImage) entries.push({ label: t("menu.saveFile"), shortcut: "Ctrl+S", run: a.saveFile });
  if (canExcludeApp) entries.push({ label: t("menu.excludeApp"), run: a.excludeApp });
  entries.push("separator");
  entries.push({ label: t("menu.delete"), shortcut: "Del", danger: true, run: a.remove });
  return entries;
}
