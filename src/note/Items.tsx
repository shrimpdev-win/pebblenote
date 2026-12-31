import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import { api, type NoteItem } from "../lib/api";
import { errorText } from "../lib/errors";
import { Icon } from "../lib/Icon";
import { uiZoom } from "../lib/theme";
import styles from "./Note.module.css";
import { sidewaysWheel } from "./sidewaysWheel";

/** What the backend's WebView2 hook listens for; the dropped files travel with the message. */
const DROP_MESSAGE = "pebblenote:item-drop";
const ITEM_DRAG = "application/x-pebblenote-item";

type WebviewBridge = { postMessageWithAdditionalObjects?: (message: string, objects: ArrayLike<unknown>) => void };
const bridge = () => (window as Window & { chrome?: { webview?: WebviewBridge } }).chrome?.webview;

const hasFiles = (event: DragEvent | React.DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");

/** PNG bytes as a `data:` URL. Icons are a few kilobytes, so the base64 cost is negligible. */
function pngDataUrl(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/png;base64,${btoa(binary)}`;
}

/** Only the stand-in glyph depends on this: a path without a file extension is drawn as a folder. */
const looksLikeFolder = (path: string) => !/\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(path);

/**
 * Icons registered on a note (F4-25): files, folders and shortcuts, opened with a click.
 * They are added by dropping them on the note or from its settings popup; only the path is kept.
 */
export function ItemShelf({ noteId, onError }: { noteId: number; onError: (message: string) => void }) {
  const [items, setItems] = useState<NoteItem[]>([]);
  const [icons, setIcons] = useState<Record<number, string | null>>({});
  const [fileDrag, setFileDrag] = useState(false);
  const [over, setOver] = useState(false);
  const [dragging, setDragging] = useState<number | null>(null);
  const [target, setTarget] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; item: NoteItem } | null>(null);
  const requested = useRef(new Set<number>());
  const errorRef = useRef(onError);
  errorRef.current = onError;

  const run = useCallback((work: Promise<unknown>) => {
    void work.catch((error) => errorRef.current(errorText(error)));
  }, []);

  useEffect(() => {
    let disposed = false;
    let generation = 0;
    const load = async () => {
      const request = ++generation;
      try {
        const loaded = await api.noteItemsList(noteId);
        if (!disposed && request === generation) setItems(loaded);
      } catch (error) {
        if (!disposed && request === generation) errorRef.current(errorText(error));
      }
    };
    const off = listen<{ id: number }>("note://items", (e) => {
      if (e.payload.id === noteId) void load();
    });
    // A drop that could not be registered (shelf full, storage busy) is reported to this window.
    const offError = getCurrentWebviewWindow().listen<string>("note://items-error", (e) => errorRef.current(String(e.payload)));
    void off.catch(() => {}).then(() => { if (!disposed) void load(); });
    return () => {
      disposed = true;
      void off.then((f) => f()).catch(() => {});
      void offError.then((f) => f()).catch(() => {});
    };
  }, [noteId]);

  // Explorer's icon for each item, fetched once; a target without one gets a plain glyph.
  useEffect(() => {
    const known = new Set(items.map((item) => item.id));
    for (const id of requested.current) if (!known.has(id)) requested.current.delete(id);
    for (const item of items) {
      if (requested.current.has(item.id)) continue;
      requested.current.add(item.id);
      void api.noteItemIcon(item.id).then(
        (data) => {
          // A data: URL, not a blob: one: the installed app's image policy (img-src) blocks blob:.
          const url = pngDataUrl(data instanceof ArrayBuffer ? new Uint8Array(data) : Uint8Array.from(data));
          setIcons((current) => ({ ...current, [item.id]: url }));
        },
        () => setIcons((current) => ({ ...current, [item.id]: null })),
      );
    }
  }, [items]);

  // The drop strip appears only while files are dragged over the note window.
  useEffect(() => {
    let depth = 0;
    const enter = (e: DragEvent) => { if (hasFiles(e) && ++depth === 1) setFileDrag(true); };
    const leave = (e: DragEvent) => { if (hasFiles(e) && --depth <= 0) { depth = 0; setFileDrag(false); setOver(false); } };
    const end = () => { depth = 0; setFileDrag(false); setOver(false); };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", end, true);
    window.addEventListener("dragend", end);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", end, true);
      window.removeEventListener("dragend", end);
    };
  }, []);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);

  const acceptFiles = (e: React.DragEvent) => {
    if (!hasFiles(e)) return false;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "link";
    return true;
  };
  const dropFiles = (e: React.DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setOver(false);
    const post = bridge()?.postMessageWithAdditionalObjects;
    if (!post || e.dataTransfer.files.length === 0) {
      onError(t("note.items.dropUnavailable"));
      return;
    }
    // The page never sees a path: WebView2 tells the backend where these files are.
    try { post.call(bridge(), DROP_MESSAGE, e.dataTransfer.files); } catch (error) { onError(errorText(error)); }
  };

  const openMenu = (e: React.MouseEvent, item: NoteItem) => {
    e.preventDefault();
    e.stopPropagation();
    const zoom = uiZoom();
    const [w, h] = [window.innerWidth / zoom, window.innerHeight / zoom];
    setMenu({ x: Math.max(4, Math.min(e.clientX / zoom, w - 176)), y: Math.max(4, Math.min(e.clientY / zoom, h - 112)), item });
  };
  const remove = (item: NoteItem) => {
    setMenu(null);
    run(api.noteItemRemove(item.id));
  };
  const dropItem = (e: React.DragEvent, index: number) => {
    if (dragging === null) return;
    e.preventDefault();
    e.stopPropagation();
    const from = items.findIndex((item) => item.id === dragging);
    setDragging(null);
    setTarget(null);
    if (from < 0 || from === index) return;
    const moved = dragging;
    // Show the new order at once; the backend's event confirms it.
    setItems((current) => {
      const next = current.filter((item) => item.id !== moved);
      next.splice(index, 0, current[from]);
      return next;
    });
    run(api.noteItemMove(moved, index));
  };

  return (
    <>
      {items.length > 0 && (
        <div ref={sidewaysWheel} className={styles.items} data-note-items onDragOver={acceptFiles} onDrop={dropFiles}>
          <div className={styles.itemList} role="list" aria-label={t("note.items.label")}>
          {items.map((item, index) => (
            <button
              key={item.id}
              type="button"
              role="listitem"
              draggable
              data-item-id={item.id}
              title={item.missing ? t("note.items.missing", { path: item.path }) : item.path}
              aria-label={item.missing ? t("note.items.missing", { path: item.label }) : item.label}
              className={`${styles.item} ${item.missing ? styles.itemMissing : ""} ${dragging === item.id ? styles.itemDragging : ""} ${target === item.id && dragging !== item.id ? styles.itemTarget : ""}`}
              onClick={() => run(api.noteItemOpen(item.id))}
              onContextMenu={(e) => openMenu(e, item)}
              onKeyDown={(e) => { if (e.key === "Delete") { e.preventDefault(); remove(item); } }}
              onDragStart={(e) => {
                e.dataTransfer.setData(ITEM_DRAG, String(item.id));
                e.dataTransfer.effectAllowed = "move";
                setDragging(item.id);
              }}
              onDragOver={(e) => {
                if (dragging === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setTarget(item.id);
              }}
              onDrop={(e) => dropItem(e, index)}
              onDragEnd={() => { setDragging(null); setTarget(null); }}
            >
              <span className={styles.itemArt}>
                {icons[item.id]
                  ? <img src={icons[item.id]!} alt="" draggable={false} />
                  : <span className={styles.itemGlyph}>{icons[item.id] === null && <Icon name={looksLikeFolder(item.path) ? "folder" : "file"} size={28} />}</span>}
                {item.missing && <span className={styles.itemWarn}><Icon name="warning" size={12} /></span>}
              </span>
              <span className={styles.itemLabel}>{item.label}</span>
            </button>
          ))}
          </div>
          {/* Shown in the compact row of a small note, which leaves little room to drop files on. */}
          <button type="button" className={styles.itemAdd} title={t("note.panel.addFile")} aria-label={t("note.panel.addFile")}
            onClick={() => run(api.noteItemsPick(noteId, false))}>
            <Icon name="plus" />
          </button>
        </div>
      )}
      {fileDrag && (
        <div className={`${styles.itemsDrop} ${over ? styles.itemsDropOver : ""}`} data-note-items-drop
          onDragEnter={(e) => { if (acceptFiles(e)) setOver(true); }}
          onDragOver={(e) => { if (acceptFiles(e)) setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={dropFiles}>
          {t("note.items.drop")}
        </div>
      )}
      {menu && (
        <div className={`${styles.menu} ${styles.itemMenu}`} role="menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
          <button type="button" role="menuitem" className={styles.mi} disabled={menu.item.missing} onClick={() => { const item = menu.item; setMenu(null); run(api.noteItemOpen(item.id)); }}>{t("note.items.open")}</button>
          <button type="button" role="menuitem" className={styles.mi} disabled={menu.item.missing} onClick={() => { const item = menu.item; setMenu(null); run(api.noteItemReveal(item.id)); }}>{t("note.items.reveal")}</button>
          <button type="button" role="menuitem" className={`${styles.mi} ${styles.danger}`} onClick={() => remove(menu.item)}>{t("note.items.remove")}</button>
        </div>
      )}
    </>
  );
}
