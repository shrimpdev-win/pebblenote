import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../i18n";
import type { Clip } from "../lib/api";
import { uiZoom } from "../lib/theme";
import { isComposingKey } from "../lib/keyboard";
import { validateSourceExe } from "../lib/exclusions";
import { TrashIcon } from "../lib/TrashIcon";
import styles from "./Flyout.module.css";

export interface MenuItem {
  label: string;
  shortcut?: string;
  danger?: boolean;
  run: () => void;
}

export type MenuEntry = MenuItem | "separator";

interface Props {
  x: number;
  y: number;
  items: MenuEntry[];
  onClose: () => void;
}

/** App-specific right-click menu, positioned at the cursor and kept inside the window. */
export function ContextMenu({ x, y, items, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const zoom = uiZoom();
  const maxWidth = Math.max(0, window.innerWidth / zoom - 8);
  const maxHeight = Math.max(0, window.innerHeight / zoom - 8);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // With the root `zoom` (text size setting), CSS `left`/`top` and `offsetWidth`/`offsetHeight`
    // are in zoomed CSS coordinates while `x`/`y` and `innerWidth`/`innerHeight` are client pixels.
    const zoom = uiZoom();
    const vw = window.innerWidth / zoom;
    const vh = window.innerHeight / zoom;
    const left = Math.max(4, Math.min(x / zoom, vw - el.offsetWidth - 4));
    const top = Math.max(4, Math.min(y / zoom, vh - el.offsetHeight - 4));
    setPos({ left, top });
  }, [x, y]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const close = (e: Event) => {
      if (e instanceof MouseEvent && ref.current?.contains(e.target as Node)) return;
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
  }, [onClose]);

  return (
    <div ref={ref} className={styles.menu} style={{ ...pos, minWidth: Math.min(200, maxWidth), maxWidth, maxHeight }} role="menu" onContextMenu={(e) => e.preventDefault()}>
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
            onClick={() => {
              onClose();
              item.run();
            }}
          >
            <span>{item.danger && <><TrashIcon /> </>}{item.label}</span>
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
