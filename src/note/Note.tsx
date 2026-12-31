import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { Selection } from "@tiptap/pm/state";
import { EditorContent, useEditor, useEditorState, type ChainedCommands, type Editor } from "@tiptap/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { t, useT, type Key } from "../i18n";
import { api, settingsApi, type AppSettings, type Note as NoteModel, type NotePatch } from "../lib/api";
import { BackgroundLayer, backgroundOpacity, effectiveBackground } from "./Background";
import { ItemShelf } from "./Items";
import { blobHashes, blobHashOf, extensions, FONT_FAMILIES, FONT_SIZES, isOpenableUrl, looksLikeMarkdown, scrollToSelection, TEXT_COLORS, TEXT_COLORS_ON_DARK, toggleTask } from "./editor";
import styles from "./Note.module.css";
import { uiZoom } from "../lib/theme";
import { Icon } from "../lib/Icon";
import { ColorPicker } from "../lib/ColorPicker";
import { contrastRatio, contrastText, cssRgbHex, noteColorStyle } from "../lib/colors";
import { SaveSession, readDraft, recoveryDraft, type NoteDraft } from "./save-session";
import { errorReason, errorText } from "../lib/errors";
import { sidewaysWheel } from "./sidewaysWheel";
import {
  BOOT_HYDRATION_RETRY_DELAYS,
  isRetryAborted,
  readNoteGeneration,
  RetryAbortedError,
  retryWithBackoff,
  SURFACE_READY_RETRY_DELAYS,
} from "../lib/retry";

const SAVE_DEBOUNCE_MS = 500;
/** The recovery snapshot (JSON, text, Markdown) is built at most this often while typing. */
const REMEMBER_THROTTLE_MS = 250;
const saveFailure = (error: unknown) => `${t("note.saveFailed")} ${errorReason(error)}`;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const TEXT_COLOR_LABELS: Record<string, Key> = {
  "#000000": "note.color.black", "#bb1f1c": "note.color.red", "#a34600": "note.color.brown",
  "#146c2e": "note.color.green", "#1859b8": "note.color.blue", "#8a2ccf": "note.color.purple",
  "#c2185b": "note.color.pink", "#5f6368": "note.color.gray", "#ffffff": "note.color.white",
  // The brighter inks of dark paper.
  "#d93025": "note.color.red", "#e8710a": "note.color.orange", "#188038": "note.color.green",
  "#1a73e8": "note.color.blue", "#9334e6": "note.color.purple",
};

function parseDoc(doc: string) {
  try {
    return JSON.parse(doc);
  } catch {
    return "";
  }
}

/**
 * Where an image meant for `pos` goes. TipTap would replace an empty line with the image; the
 * cursor in that line then lands on an image and selects it, so the next key or paste deletes
 * it. The line is kept instead: below the image, or above it where a line must come first (lists).
 */
function imagePlace(editor: Editor, pos: number): { pos: number; besideEmptyLine: boolean } {
  const $pos = editor.state.doc.resolve(pos);
  if (!$pos.parent.isTextblock || $pos.parent.childCount > 0) return { pos, besideEmptyLine: false };
  const index = $pos.index(-1);
  const fitsAbove = $pos.node(-1).canReplaceWith(index, index, editor.schema.nodes.image);
  return { pos: fitsAbove ? $pos.before() : $pos.after(), besideEmptyLine: true };
}

/**
 * Uploads pasted/dropped image files and inserts them sequentially in the original order,
 * each right after the previous one.
 *
 * The place is fixed when the files arrive and follows later edits. Inserting at whatever is
 * selected when the upload ends would replace text the user selected while waiting.
 */
function insertImages(editor: Editor, files: File[], runTask: (key: string, work: () => Promise<void>) => void, at?: number): boolean {
  const images = files.filter((f) => f.type.startsWith("image/"));
  if (images.length === 0) return false;
  // A paste replaces the selection, as any paste does; that happens now, not after the upload.
  const replacing = at === undefined && !editor.state.selection.empty;
  if (replacing) editor.commands.deleteSelection();
  let pos = Math.min(at ?? editor.state.selection.from, editor.state.doc.content.size);
  // Deleting a selected image can select its neighbour, which the next key or paste would delete.
  if (replacing && !editor.state.selection.empty) {
    const { doc, tr } = editor.state;
    const text = Selection.findFrom(doc.resolve(pos), 1, true) ?? Selection.findFrom(doc.resolve(pos), -1, true);
    if (text) editor.view.dispatch(tr.setSelection(text));
  }
  let inserting = false;
  // Text typed at the same spot stays after the image (-1); our own insert moves past it (1).
  const follow = ({ transaction }: { transaction: { mapping: { map(pos: number, assoc?: number): number } } }) => {
    pos = transaction.mapping.map(pos, inserting ? 1 : -1);
  };
  editor.on("transaction", follow);
  let next = 0;
  // A failed batch resumes at its first failed file, without repeating earlier images.
  runTask(`${crypto.randomUUID()}:${images[0].name}`, async () => {
    while (next < images.length) {
      const file = images[next];
      const bytes = new Uint8Array(await file.arrayBuffer());
      const url = (await api.blobPut(bytes)).url;
      if (editor.isDestroyed) throw new Error("editor_closed_during_upload");
      const place = imagePlace(editor, Math.min(pos, editor.state.doc.content.size));
      inserting = true;
      try {
        // The user's selection is left where it is.
        editor.commands.insertContentAt(place.pos, { type: "image", attrs: { src: url } }, { updateSelection: false });
      } finally {
        inserting = false;
      }
      // Beside a kept empty line, the next image of this batch follows this one (an image is 1 long).
      if (place.besideEmptyLine) pos = place.pos + 1;
      next++;
    }
    // Kept while a failed batch waits for a retry; dropped once every image is in.
    editor.off("transaction", follow);
  });
  return true;
}

/** A failed save or action: the message scrolls, the buttons below it stay in reach in the smallest note. */
function NoteAlert({ message, children }: { message: string; children: React.ReactNode }) {
  return (
    <div className={styles.alert} role="alert">
      <p className={styles.alertText}>{message}</p>
      <div className={styles.alertActions}>{children}</div>
    </div>
  );
}

type Popup = "list" | "color" | "font" | "size" | null;

/** `plainPaper`: no background image behind the text, so the paper colour decides what reads. */
function Toolbar({ editor, plainPaper }: { editor: Editor; plainPaper: boolean }) {
  const [popup, setPopup] = useState<Popup>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const popupSelection = useRef<{ from: number; to: number; empty: boolean } | null>(null);
  /** The button that opened the menu, and whether it was pressed with the keyboard. */
  const opener = useRef<{ button: HTMLButtonElement; keyboard: boolean } | null>(null);
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      underline: e.isActive("underline"),
      strike: e.isActive("strike"),
      bullet: e.isActive("bulletList"),
      ordered: e.isActive("orderedList"),
      task: e.isActive("taskList"),
      highlight: e.isActive("highlight"),
      color: e.getAttributes("textStyle").color as string | undefined,
      fontSize: (e.getAttributes("textStyle").fontSize as string | undefined) ?? null,
      fontFamily: (e.getAttributes("textStyle").fontFamily as string | undefined) ?? null,
    }),
  });

  // A menu sits above the toolbar, scrolling there when the note is tall enough to show a
  // useful part of it. A low note gives it the whole note instead, over the toolbar and shelf,
  // so it never scrolls more than once. The current choice is scrolled into view, and a menu
  // opened from the keyboard takes the focus there.
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!popup || !toolbar) return;
    const note = toolbar.parentElement!;
    const menu = toolbar.querySelector<HTMLElement>(`#note-toolbar-${popup}`)!;
    const fit = () => {
      const zoom = uiZoom();
      const bar = toolbar.getBoundingClientRect(), box = note.getBoundingClientRect();
      const above = Math.max(24, (bar.top - box.top) / zoom - 10);
      const inPlace = menu.scrollHeight + 2 <= above || above >= 200;
      menu.style.bottom = inPlace ? "" : `${4 - (box.bottom - bar.bottom) / zoom}px`;
      menu.style.maxHeight = `${inPlace ? above : box.height / zoom - 8}px`;
    };
    fit();
    // Not scrollIntoView: that could also shift the note, which only hides its overflow.
    const selected = menu.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
    if (selected) menu.scrollTop = selected.offsetTop - (menu.clientHeight - selected.offsetHeight) / 2;
    if (opener.current?.keyboard) {
      (menu.querySelector<HTMLElement>(`[aria-selected="true"], .${styles.dot}[aria-pressed="true"]`)
        ?? menu.querySelector<HTMLElement>("[data-choice]"))?.focus();
    }
    const observer = new ResizeObserver(fit);
    for (const element of [toolbar, note, menu]) observer.observe(element);
    window.addEventListener("resize", fit);
    return () => { observer.disconnect(); window.removeEventListener("resize", fit); };
  }, [popup]);

  // Close popups on outside click or Escape.
  useEffect(() => {
    if (!popup) return;
    const onDown = (e: MouseEvent) => {
      if (!toolbarRef.current?.contains(e.target as Node)) setPopup(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Focus inside the menu goes back to the button that opened it, not to nowhere.
      if (toolbarRef.current?.querySelector(`#note-toolbar-${popup}`)?.contains(document.activeElement)) opener.current?.button.focus();
      setPopup(null);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [popup]);

  const btn = (active: boolean, title: string, label: React.ReactNode, run: (event: React.MouseEvent<HTMLButtonElement>) => void, cls = "", opens: Popup = null, name = title) => (
    <button type="button" title={title} aria-label={name} aria-pressed={opens ? undefined : active}
      aria-description={opens && opens !== "list" ? t("note.tb.applyTip") : undefined}
      aria-expanded={opens ? popup === opens : undefined} aria-controls={opens ? `note-toolbar-${opens}` : undefined}
      className={`${active ? styles.on : ""} ${cls}`} onMouseDown={(e) => e.preventDefault()}
      onFocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })} onClick={run}>
      {label}
    </button>
  );
  const toggle = (p: Popup, event: React.MouseEvent<HTMLButtonElement>) => {
    const { from, to, empty } = editor.state.selection;
    popupSelection.current = { from, to, empty };
    // detail 0 is the keyboard (Enter or Space), which then works inside the menu.
    opener.current = { button: event.currentTarget, keyboard: event.detail === 0 };
    setPopup((cur) => (cur === p ? null : p));
  };
  /** Arrows, Home and End move among a menu's choices; the colour fields keep their own keys.
   *  Tab past either end closes the menu and goes on from the button that opened it. */
  const onMenuKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      const stops = event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)");
      if (event.target !== stops[event.shiftKey ? 0 : stops.length - 1]) return;
      // Backwards ends on that button; forwards the browser moves on from it, the menu gone.
      if (event.shiftKey) event.preventDefault();
      opener.current!.button.focus();
      flushSync(() => setPopup(null));
      return;
    }
    const choices = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-choice]")];
    const index = choices.indexOf(event.target as HTMLElement);
    if (index < 0) return;
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 : step ? (index + step + choices.length) % choices.length : -1;
    if (next < 0) return;
    event.preventDefault();
    choices[next].focus();
  };
  const chain = () => editor.chain().focus();
  /** With no selection, style changes apply to the whole note (then the cursor is restored). */
  const applyStyle = (run: (c: ChainedCommands) => ChainedCommands) => {
    // A custom colour input legitimately takes focus away from the editor.
    // Restore the selection captured when the popup opened before applying it.
    const { from, to, empty } = popupSelection.current ?? editor.state.selection;
    const start = editor.chain().focus(undefined, { scrollIntoView: false });
    (empty ? run(start.selectAll()).setTextSelection({ from, to }) : run(start.setTextSelection({ from, to }))).run();
    // A larger size can push the changed text out of view.
    scrollToSelection(editor.view, true);
    setPopup(null);
  };

  const sizeLabel = s.fontSize ? s.fontSize.replace("px", "") : "14";
  const fontLabel = FONT_FAMILIES.find((f) => f.css === s.fontFamily)?.label;
  const caret = <Icon name="chevronDown" size={12} />;
  // Dark paper (Neon, or a dark custom colour) keeps the brighter inks; light papers need darker ones.
  const paper = popup === "color" ? cssRgbHex(getComputedStyle(editor.view.dom).getPropertyValue("--note-bg")) : null;
  // On plain paper a colour that all but vanishes into it is not offered, unless the text has it.
  const inks = (paper && contrastText(paper) === "#FFFFFF" ? TEXT_COLORS_ON_DARK : TEXT_COLORS)
    .filter((c) => !plainPaper || !paper || c === s.color || contrastRatio(c, paper) >= 2);

  return (
    <div ref={toolbarRef} className={`${styles.toolbar} ${popup ? styles.toolbarPinned : ""}`} onBlur={(event) => {
      // Focus moving on to something else, such as back into the text, leaves no menu behind.
      const next = event.relatedTarget as Node | null;
      if (next && !event.currentTarget.contains(next)) setPopup(null);
    }}>
      <div ref={sidewaysWheel} className={styles.toolbarControls}>
      {btn(s.bold, t("note.tb.bold"), <b>B</b>, () => chain().toggleBold().run())}
      {btn(s.italic, t("note.tb.italic"), <i>I</i>, () => chain().toggleItalic().run())}
      {btn(s.underline, t("note.tb.underline"), <u>U</u>, () => chain().toggleUnderline().run())}
      {btn(s.strike, t("note.tb.strike"), <s>S</s>, () => chain().toggleStrike().run())}
      <span className={styles.sep} />
      {btn(s.task, t("note.tb.task"), <Icon name="checklist" />, () => chain().toggleTaskList().run())}
      {btn(
        popup === "list" || s.bullet || s.ordered,
        `${t("note.tb.bullet")} / ${t("note.tb.ordered")}`,
        <>
          <Icon name={s.ordered ? "numbers" : "bullets"} />
          {caret}
        </>,
        (event) => toggle("list", event),
        styles.dropBtn,
        "list",
      )}
      <span className={styles.sep} />
      {btn(
        popup === "color" || s.highlight,
        `${t("note.tb.color.title")} / ${t("note.tb.highlight")} · ${t("note.tb.applyTip")}`,
        <>
          <span className={styles.aa} aria-hidden="true">A</span>
          {caret}
        </>,
        (event) => toggle("color", event),
        styles.dropBtn,
        "color",
        `${t("note.tb.color.title")} / ${t("note.tb.highlight")}`,
      )}
      {btn(
        popup === "font",
        `${t("note.tb.fontFamily")}${fontLabel ? `: ${fontLabel}` : ""} · ${t("note.tb.applyTip")}`,
        <>
          <span aria-hidden="true" style={s.fontFamily ? { fontFamily: s.fontFamily } : undefined}>{t("note.tb.fontSample")}</span>
          {caret}
        </>,
        (event) => toggle("font", event),
        styles.dropBtn,
        "font",
        `${t("note.tb.fontFamily")}: ${fontLabel || s.fontFamily || t("note.tb.fontFamilyDefault")}`,
      )}
      {btn(
        popup === "size",
        `${t("note.tb.fontSize")} · ${t("note.tb.applyTip")}`,
        <>
          {sizeLabel}
          {caret}
        </>,
        (event) => toggle("size", event),
        styles.dropBtn,
        "size",
        `${t("note.tb.fontSize")}: ${sizeLabel}`,
      )}
      </div>

      {popup === "list" && (
        <div id="note-toolbar-list" aria-label={`${t("note.tb.bullet")} / ${t("note.tb.ordered")}`} className={`${styles.popup} ${styles.list} ${styles.listMenu}`} onKeyDown={onMenuKey} onMouseDown={(e) => e.preventDefault()} role="listbox">
          {([
            { active: s.bullet, icon: "bullets", label: t("note.tb.bullet"), run: () => chain().toggleBulletList().run() },
            { active: s.ordered, icon: "numbers", label: t("note.tb.ordered"), run: () => chain().toggleOrderedList().run() },
          ] as const).map((o) => (
            <button
              key={o.icon}
              data-choice
              type="button"
              role="option"
              aria-selected={o.active}
              className={o.active ? styles.optOn : ""}
              onClick={() => {
                o.run();
                setPopup(null);
              }}
            >
              <span className={styles.check}>{o.active && <Icon name="check" size={12} />}</span>
              <Icon name={o.icon} />
              {o.label.replace(/ \(.*\)$/, "")}
            </button>
          ))}
        </div>
      )}
      {popup === "color" && (
        <div id="note-toolbar-color" role="group" aria-labelledby="note-toolbar-color-name" className={`${styles.popup} ${styles.colorPopup}`} onKeyDown={onMenuKey} onMouseDown={(e) => {
          if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
        }}>
          {/* The highlighter shares the heading's row, so a low note shows both without scrolling. */}
          <div className={styles.popupHead}>
            <p id="note-toolbar-color-name" className={styles.popupName}>{t("note.tb.color")}</p>
            <button
              data-choice
              type="button"
              aria-pressed={s.highlight}
              className={styles.highlightBtn}
              onClick={() => {
                chain().toggleHighlight().run();
                setPopup(null);
              }}
            >
              <span className={styles.hlSwatch} /> {t("note.tb.highlight")}
            </button>
          </div>
          <div className={styles.colors}>
            {inks.map((c) => (
              <button key={c} data-choice type="button" title={`${t("note.tb.color")}: ${t(TEXT_COLOR_LABELS[c])}`}
                aria-label={`${t("note.tb.color")}: ${t(TEXT_COLOR_LABELS[c])}`} aria-pressed={s.color === c}
                className={styles.dot} style={{ background: c }} onClick={() => applyStyle((x) => x.setColor(c))} />
            ))}
            <button data-choice type="button" title={t("note.tb.clearColor")} aria-label={t("note.tb.clearColor")} className={styles.dotClear} onClick={() => applyStyle((x) => x.unsetColor())} />
          </div>
          <ColorPicker
            label={t("color.custom")}
            value={cssRgbHex(s.color ?? getComputedStyle(editor.view.dom).getPropertyValue("--note-text")) ?? "#000000"}
            onCommit={(hex) => applyStyle((chain) => chain.setColor(hex))}
          />
        </div>
      )}
      {popup === "font" && (
        <div id="note-toolbar-font" aria-label={t("note.tb.fontFamily")} className={`${styles.popup} ${styles.list}`} onKeyDown={onMenuKey} onMouseDown={(e) => e.preventDefault()} role="listbox">
          {[{ label: t("note.tb.fontFamilyDefault"), css: "" }, ...FONT_FAMILIES].map((f) => {
            const active = (s.fontFamily ?? "") === f.css;
            return (
              <button
                key={f.css || "default"}
                data-choice
                type="button"
                role="option"
                aria-selected={active}
                className={active ? styles.optOn : ""}
                style={f.css ? { fontFamily: f.css } : undefined}
                onClick={() => applyStyle((c) => (f.css ? c.setFontFamily(f.css) : c.unsetFontFamily()))}
              >
                <span className={styles.check}>{active && <Icon name="check" size={12} />}</span>
                {f.label}
              </button>
            );
          })}
        </div>
      )}
      {popup === "size" && (
        <div id="note-toolbar-size" aria-label={t("note.tb.fontSize")} className={`${styles.popup} ${styles.list} ${styles.sizeList}`} onKeyDown={onMenuKey} onMouseDown={(e) => e.preventDefault()} role="listbox">
          {FONT_SIZES.map((px) => {
            const value = px ? `${px}px` : null;
            const active = s.fontSize === value;
            return (
              <button
                key={px ?? "default"}
                data-choice
                type="button"
                role="option"
                aria-selected={active}
                className={active ? styles.optOn : ""}
                onClick={() => applyStyle((c) => (value ? c.setFontSize(value) : c.unsetFontSize()))}
              >
                <span className={styles.check}>{active && <Icon name="check" size={12} />}</span>
                {px ? `${px}px` : t("note.tb.fontDefault")}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function Note({ id, themeVersion }: { id: number; themeVersion: number }) {
  useT();
  const [note, setNote] = useState<NoteModel | null>(null);
  /** Settings > Notes: whether notes snap to each other (the drag hint follows it). */
  const [snap, setSnap] = useState(true);
  /** The "이 메모 설정" popup beside this note (src-tauri/src/note_panel.rs). */
  const [panelOpen, setPanelOpen] = useState(false);
  /** Right-click menu on a stored image inside the note. */
  const [imgMenu, setImgMenu] = useState<{ x: number; y: number; hash: string; img: HTMLImageElement } | null>(null);
  const [title, setTitle] = useState("");
  const saveTimer = useRef<number | undefined>(undefined);
  const editorRef = useRef<Editor | null>(null);
  const titleRef = useRef("");
  /** The stored title this window last loaded or wrote; null when a failed write leaves it
   *  unknown. The title counts as edited here only while `titleRef` differs from it, so saving
   *  the body never undoes a rename made in the library. */
  const baseTitle = useRef<string | null>("");
  const ready = useRef(false);
  const refreshNoteRef = useRef<(() => Promise<void>) | null>(null);
  const activeFlush = useRef<number | null>(null);
  /** The edit lock as the editor must obey it right now; `note.editLocked` is the stored value. */
  const lockedRef = useRef(false);
  const lockBusy = useRef(false);
  /** Whether the note was locked when the current click sequence began. */
  const armed = useRef(false);
  /** A click on a locked note's padlock does nothing by itself: the note then says how to unlock. */
  const [lockHint, setLockHint] = useState(false);
  const lockHintTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(lockHintTimer.current), []);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const surfaceQueue = useRef<Promise<unknown>>(Promise.resolve());
  // The backend waits for flush ACKs only from windows that reported a ready surface, so
  // report ready once `note://flush` can reach this window (PRD-0.2 B-08).
  const flushListening = useRef<ReturnType<typeof deferred> | null>(null);
  flushListening.current ??= deferred();
  const [surfaceError, setSurfaceError] = useState<string | null>(null);
  const [surfaceRetry, setSurfaceRetry] = useState(0);
  const [frozen, setFrozen] = useState(false);
  const [imageFailures, setImageFailures] = useState<string[]>([]);
  const [draftRecovered, setDraftRecovered] = useState(false);
  const draftKey = `pn.note.draft.${id}`;
  const nativeSession = useRef(crypto.randomUUID());
  const draftClock = useRef(0);
  const reloadRef = useRef<(() => Promise<void>) | null>(null);
  const sessionRef = useRef<SaveSession<NoteDraft> | null>(null);
  if (!sessionRef.current) {
    sessionRef.current = new SaveSession<NoteDraft>(async (draft, { checkpointFailed }) => {
      const titleEdited = draft.title !== baseTitle.current;
      try {
        await invoke("note_save", {
          id, title: draft.title, titleEdited, doc: draft.doc, contentText: draft.text, contentMd: draft.markdown, blobHashes: draft.blobs,
          checkpointFailed, session: nativeSession.current, draftAt: draft.at,
        });
        if (titleEdited) baseTitle.current = draft.title;
      } catch (e) {
        if (titleEdited) baseTitle.current = null;
        setSaveError(saveFailure(e));
        throw e;
      }
    }, () => {
      setSaveError(null);
      try { localStorage.removeItem(draftKey); } catch { /* Committed DB remains authoritative. */ }
    }, async (draft, revision) => {
      try {
        await api.noteDraftPut(id, nativeSession.current, revision, draft);
      } catch (error) {
        setSaveError(`${t("note.draftUnavailable")} ${errorReason(error)}`);
        throw error;
      }
    });
  }
  const session = sessionRef.current;

  const remember = useCallback((current = editorRef.current) => {
    if (!ready.current || !current) return;
    const json = current.getJSON();
    const draft: NoteDraft = {
      version: 1, title: titleRef.current, doc: JSON.stringify(json),
      text: current.getText({ blockSeparator: "\n" }).replace(/\n{2,}/g, "\n").trim(),
      markdown: current.getMarkdown(), blobs: blobHashes(json), at: Math.max(Date.now(), draftClock.current + 1),
    };
    draftClock.current = draft.at;
    session.update(draft);
    // Fast renderer fallback; durable recovery is the independent native journal ACK.
    try { localStorage.setItem(draftKey, JSON.stringify(draft)); }
    catch { setSaveError(t("note.draftUnavailable")); }
  }, [draftKey, session]);

  // Building the snapshot serializes the whole document three ways and writes it; doing that
  // on every keystroke made typing in long notes lag. It now runs at most every 250 ms while
  // typing, and always right before a save, hide or close (PRD-0.2 B-09).
  const rememberTimer = useRef<number | undefined>(undefined);
  const rememberSoon = useCallback(() => {
    if (rememberTimer.current !== undefined) return;
    rememberTimer.current = window.setTimeout(() => {
      rememberTimer.current = undefined;
      remember();
    }, REMEMBER_THROTTLE_MS);
  }, [remember]);
  const rememberNow = useCallback(() => {
    if (rememberTimer.current === undefined) return;
    window.clearTimeout(rememberTimer.current);
    rememberTimer.current = undefined;
    remember();
  }, [remember]);
  useEffect(() => () => window.clearTimeout(rememberTimer.current), []);

  const save = useCallback(async () => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    rememberNow();
    await session.save();
  }, [session, rememberNow]);

  const flush = useCallback(async () => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    if (!ready.current) throw new Error("note_not_loaded");
    rememberNow();
    await session.flush();
  }, [session, rememberNow]);

  const runImageTask = useCallback((key: string, work: () => Promise<void>) => {
    void session.task(key, work).then(() => {
      setImageFailures(session.failedTasks);
      void save().catch(() => {});
    }, () => setImageFailures(session.failedTasks));
  }, [session, save]);

  const editor = useEditor({
    extensions,
    content: "",
    editable: false,
    autofocus: false,
    onUpdate: () => {
      rememberSoon();
      window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => void save().catch(() => {}), SAVE_DEBOUNCE_MS);
    },
    editorProps: {
      // Memos are scribbles, not documents: no browser spellcheck squiggles.
      attributes: { "aria-label": t("note.placeholder"), spellcheck: "false", autocorrect: "off", autocapitalize: "off" },
      handleDOMEvents: {
        // A locked note still takes ticks, and nothing else. Not while it loads, saves before
        // closing, or is being locked or unlocked.
        change: (view, event) => {
          const box = event.target as HTMLElement;
          if (view.editable || !lockedRef.current || lockBusy.current || !ready.current || activeFlush.current !== null) return false;
          return box.matches('input[type="checkbox"]') && toggleTask(view, box);
        },
      },
      handlePaste: (_view, event) => {
        const data = event.clipboardData;
        const editor = editorRef.current;
        if (!data || !editor) return false;
        const plain = data.getData("text/plain");
        // Plain Markdown (no rich HTML alongside it) is converted into formatted content.
        if (plain && !data.getData("text/html") && looksLikeMarkdown(plain)) {
          editor.commands.insertContent(plain, { contentType: "markdown" });
          return true;
        }
        // Text wins when present (e.g. Office copies text + a bitmap of it).
        if (plain) return false;
        return insertImages(editor, [...data.files], runImageTask);
      },
      // Ctrl+click opens a link in the default browser / mail client (never inside the note).
      handleClick: (_view, _pos, event) => {
        if (!(event.ctrlKey || event.metaKey)) return false;
        const href = (event.target as HTMLElement | null)?.closest("a")?.getAttribute("href");
        if (!href || !isOpenableUrl(href)) return false;
        event.preventDefault();
        api.noteOpenUrl(href).catch((e) => setActionError(errorText(e)));
        return true;
      },
      handleDrop: (view, event) => {
        const files = [...(event.dataTransfer?.files ?? [])];
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        return editorRef.current ? insertImages(editorRef.current, files, runImageTask, pos) : false;
      },
      handleScrollToSelection: (view) => scrollToSelection(view),
    },
  });
  editorRef.current = editor;

  useEffect(() => {
    if (!editor) return;
    let disposed = false;
    const controller = new AbortController();
    const fetchInitial = (retryTransient: boolean) => {
      const read = () => Promise.all([api.noteGet(id), api.noteDraftGet(id, nativeSession.current)]);
      if (!retryTransient) return read();
      return retryWithBackoff(read, {
        delays: BOOT_HYDRATION_RETRY_DELAYS,
        signal: controller.signal,
      });
    };
    const loadContent = async (retryTransient: boolean) => {
      ready.current = false;
      editor.setEditable(false, false);
      const [n, recovery] = await fetchInitial(retryTransient);
      if (disposed) return;
      if (!recovery || !Object.prototype.hasOwnProperty.call(recovery, "checkpoint") || (recovery.localAfter !== null
        && (!Number.isSafeInteger(recovery.localAfter) || recovery.localAfter < 0))) {
        throw new Error("invalid_native_recovery_state");
      }
      setNote(n);
      lockedRef.current = Boolean(n.editLocked);
      let local: NoteDraft | null = null;
      try { local = readDraft(localStorage.getItem(draftKey)); } catch { /* native journal remains available */ }
      const persisted = recovery.checkpoint;
      const native = persisted ? readDraft(JSON.stringify(persisted.draft)) : null;
      if (persisted && !native) throw new Error("invalid_native_draft");
      const draft = recoveryDraft(local, native, recovery.localAfter);
      draftClock.current = Math.max(local?.at ?? 0, native?.at ?? 0, recovery.localAfter ?? 0);
      // Only the ACK for the latest revision clears the checkpoint. A previous
      // delayed write can commit after this draft's timestamp, so DB time cannot
      // decide whether a remaining draft contains unsaved user input.
      const initialTitle = draft?.title ?? n.title;
      titleRef.current = initialTitle;
      baseTitle.current = n.title;
      setTitle(initialTitle);
      // Loading is not an edit: in the undo history, the first Ctrl+Z would empty the note
      // and the emptied document would then be saved.
      editor.chain().setMeta("addToHistory", false)
        .setContent(parseDoc(draft?.doc ?? n.doc), { emitUpdate: false }).run();
      ready.current = true;
      // TipTap emits an update for setEditable by default. Lock/unlock is not
      // user input and must not replace recovery state or create a blank draft.
      editor.setEditable(activeFlush.current === null && !lockedRef.current, false);
      setLoadFailed(false);
      setSaveError(null);
      if (draft) {
        setDraftRecovered(true);
        session.update(draft);
      }
      if (!lockedRef.current && document.hasFocus() && !n.contentText && n.doc.length < 80) editor?.commands.focus("end");
    };
    const load = async (retryTransient = false) => {
      try {
        await loadContent(retryTransient);
      } catch (error) {
        if (disposed || isRetryAborted(error)) return;
        setLoadFailed(true);
        throw error;
      }
    };
    reloadRef.current = () => load(false);
    void load(true).then(() => { if (!disposed) return save(); }).catch((error) => {
      if (!disposed && !isRetryAborted(error)) setSaveError(saveFailure(error));
    });
    return () => { disposed = true; controller.abort(); ready.current = false; reloadRef.current = null; };
  }, [id, editor, draftKey, session, save]);

  // Flush pending edits when the note loses focus. `beforeunload` is best effort only;
  // closing the window goes through `note://flush` below.
  // Track window focus so the title bar can fade out while the note is inactive.
  const [active, setActive] = useState(() => document.hasFocus());
  useEffect(() => {
    const on = () => setActive(true);
    const off = () => setActive(false);
    window.addEventListener("focus", on);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("focus", on);
      window.removeEventListener("blur", off);
    };
  }, []);

  useEffect(() => {
    const onLeave = () => void flush().catch(() => {});
    window.addEventListener("blur", onLeave);
    window.addEventListener("beforeunload", onLeave);
    return () => {
      window.removeEventListener("blur", onLeave);
      window.removeEventListener("beforeunload", onLeave);
    };
  }, [flush]);

  // Every close entry point uses a correlated ACK. Only the backend destroys windows.
  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    let unlistenFlush: (() => void) | undefined;
    let unlistenResume: (() => void) | undefined;
    const subscribe = async <T,>(event: string, handler: (event: { payload: T }) => void) => {
      const stop = await retryWithBackoff(() => listen<T>(event, handler), {
        delays: BOOT_HYDRATION_RETRY_DELAYS,
        signal: controller.signal,
      });
      if (disposed) {
        stop();
        return undefined;
      }
      return stop;
    };
    const listening = flushListening.current;
    void Promise.all([
      subscribe<{ id: number; request: number }>("note://flush", async (e) => {
        if (e.payload.id !== id) return;
        const request = e.payload.request;
        activeFlush.current = request;
        setFrozen(true);
        editorRef.current?.setEditable(false, false);
        try {
          await flush();
          if (activeFlush.current !== request) return;
          await invoke("note_flush_ack", { id, request, success: true });
        } catch (error) {
          if (activeFlush.current !== request) return;
          activeFlush.current = null;
          setSaveError(session.failedTasks.length ? t("note.uploadFailed", { name: session.failedTasks[0].split(":").slice(1).join(":") }) : saveFailure(error));
          setFrozen(false);
          editorRef.current?.setEditable(ready.current && !lockedRef.current, false);
          await invoke("note_flush_ack", { id, request, success: false }).catch(() => {});
        }
      }).then((stop) => { unlistenFlush = stop; }),
      subscribe<{ timeout?: boolean }>("note://resume", (e) => {
        activeFlush.current = null;
        setFrozen(false);
        editorRef.current?.setEditable(ready.current && !lockedRef.current, false);
        if (e.payload?.timeout) setSaveError(t("note.saveTimeout"));
      }).then((stop) => { unlistenResume = stop; }),
    ]).catch(() => {}).finally(() => {
      if (!disposed) listening?.resolve();
    });
    return () => {
      disposed = true;
      controller.abort();
      activeFlush.current = null;
      unlistenFlush?.();
      unlistenResume?.();
    };
  }, [id, flush, session]);

  useEffect(() => {
    let disposed = false;
    let changed = false;
    const controller = new AbortController();
    const apply = (s: AppSettings) => {
      if (!disposed) setSnap(s.noteSnap !== false);
    };
    const off = listen<AppSettings>("settings://changed", (e) => {
      changed = true;
      controller.abort();
      apply(e.payload);
    });
    void off.catch(() => {}).then(() =>
      retryWithBackoff(() => settingsApi.getAll(), {
        delays: BOOT_HYDRATION_RETRY_DELAYS,
        signal: controller.signal,
      }),
    ).then((s) => { if (!disposed && !changed) apply(s); }).catch(() => {});
    return () => { disposed = true; controller.abort(); void off.then((f) => f()).catch(() => {}); };
  }, []);

  useEffect(() => {
    const off = listen<{ id: number; open: boolean }>("notepanel://state", (e) => {
      if (e.payload.id === id) setPanelOpen(e.payload.open);
    });
    return () => { void off.then((f) => f()); };
  }, [id]);

  const applyEditable = useCallback(() => {
    editorRef.current?.setEditable(ready.current && activeFlush.current === null && !lockedRef.current, false);
  }, []);

  useEffect(() => {
    let generation = 0;
    let disposed = false;
    const refresh = async () => {
      const request = ++generation;
      const titleAtRequest = titleRef.current;
      const baseAtRequest = baseTitle.current;
      try {
        const n = await api.noteGet(id);
        if (disposed || request !== generation) return;
        setNote((prev) =>
          prev
            ? { ...prev, title: n.title, color: n.color, alwaysOnTop: n.alwaysOnTop, desk: n.desk, bgHash: n.bgHash, bgChoices: n.bgChoices, bgTint: n.bgTint, bgBlur: n.bgBlur, bgPos: n.bgPos, bgTransparent: n.bgTransparent, bgOpacity: n.bgOpacity, bgLocked: n.bgLocked, editLocked: n.editLocked }
            : n,
        );
        if (!lockBusy.current && lockedRef.current !== Boolean(n.editLocked)) {
          lockedRef.current = Boolean(n.editLocked);
          applyEditable();
        }
        // Renamed from the library: take the new title over, even with unsaved body text or the
        // field focused. Only a title edited in this window wins over it.
        if (n.title === titleRef.current || titleRef.current !== titleAtRequest) return;
        // This window's own title write finished meanwhile, so the answer may predate it.
        if (baseTitle.current !== baseAtRequest) { void refresh(); return; }
        if (titleRef.current !== baseTitle.current) return;
        // The backend trims titles; leave a space the user has just typed in the field alone.
        if (titleRef.current.trim() === n.title && document.activeElement?.tagName === "INPUT") return;
        setTitle(n.title);
        titleRef.current = n.title;
        baseTitle.current = n.title;
        // A pending draft still carries the old title, which recovery after a crash would restore.
        if (session.dirty) {
          remember();
          window.clearTimeout(saveTimer.current);
          saveTimer.current = window.setTimeout(() => void save().catch(() => {}), 400);
        }
      } catch (error) { if (!disposed && request === generation) setSaveError(errorText(error)); }
    };
    refreshNoteRef.current = refresh;
    const off = listen<{ id: number }>("note://changed", (e) => {
      if (e.payload.id === id) void refresh();
    });
    return () => { disposed = true; refreshNoteRef.current = null; void off.then((f) => f()); };
  }, [id, session, remember, save, applyEditable]);

  const patch = async (p: NotePatch) => { await api.notePatch(id, p); await refreshNoteRef.current?.(); };
  const runAction = (work: Promise<unknown>) => {
    setActionError(null);
    void work.catch((e) => setActionError(errorText(e)));
  };

  useEffect(() => {
    if (!imgMenu) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setImgMenu(null);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [imgMenu]);
  const onBodyContextMenu = (e: React.MouseEvent) => {
    if (lockedRef.current) return;
    const img = (e.target as HTMLElement).closest?.("img");
    const hash = blobHashOf(img?.getAttribute("src"));
    if (!img || !hash) return;
    e.preventDefault();
    const zoom = uiZoom();
    const [w, h] = [window.innerWidth / zoom, window.innerHeight / zoom];
    setImgMenu({ x: Math.max(4, Math.min(e.clientX / zoom, w - 214)), y: Math.max(4, Math.min(e.clientY / zoom, h - 84)), hash, img });
  };
  /** Makes an image in the note the background; `move` also removes it from the text. */
  const imageToBackground = async (move: boolean) => {
    const target = imgMenu;
    setImgMenu(null);
    if (!target) return;
    try {
      await patch({ background: target.hash });
    } catch (e) {
      setActionError(errorText(e));
      return;
    }
    const editor = editorRef.current;
    if (!move || !editor) return;
    let guess = 0;
    try {
      guess = editor.view.posAtDOM(target.img, 0);
    } catch {
      // detached node: fall back to the first matching image
    }
    let best = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "image" && blobHashOf(node.attrs.src as string) === target.hash) {
        if (best < 0 || Math.abs(pos - guess) < Math.abs(best - guess)) best = pos;
      }
    });
    if (best >= 0) editor.chain().focus().setNodeSelection(best).deleteSelection().run();
  };
  const saveTitle = (value: string) => {
    titleRef.current = value;
    remember();
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void save().catch(() => {}), 400);
  };
  const hide = async () => {
    try { await api.noteHide(id); } catch (error) { setSaveError((previous) => previous ?? saveFailure(error)); }
  };
  const locked = Boolean(note?.editLocked);
  /** Turns the edit lock on or off. What was typed is saved before the note is locked, so a
   *  locked note never holds unsaved text. Resolves to whether the change was stored. */
  const setLock = async (next: boolean) => {
    window.clearTimeout(lockHintTimer.current);
    setLockHint(false);
    if (lockBusy.current || !ready.current || activeFlush.current !== null) return false;
    lockBusy.current = true;
    setActionError(null);
    try {
      if (next) {
        lockedRef.current = true;
        applyEditable();
        setImgMenu(null);
        if (panelOpen) await api.notePanelToggle(id, false).then((open) => { if (!open) setPanelOpen(false); }, () => {});
        await flush();
      }
      await api.notePatch(id, { editLocked: next });
      lockedRef.current = next;
      setNote((prev) => prev && { ...prev, editLocked: next });
      return true;
    } catch (error) {
      lockedRef.current = !next;
      setActionError(next ? saveFailure(error) : errorText(error));
      return false;
    } finally {
      lockBusy.current = false;
      applyEditable();
      void refreshNoteRef.current?.();
    }
  };
  /** A double-click anywhere on a locked note unlocks it and puts the caret where it was clicked. */
  const unlockAt = async (target: HTMLElement, left: number, top: number) => {
    const onTitle = Boolean(target.closest(`.${styles.titleBox}`));
    const input = surfaceRef.current?.querySelector<HTMLInputElement>(`.${styles.title}`);
    // Measured now: unlocking brings back the toolbar and the shelf, which move the text.
    const pos = target.closest(".ProseMirror") ? editorRef.current?.view.posAtCoords({ left, top })?.pos : undefined;
    if (!await setLock(false)) return;
    if (onTitle) input?.focus();
    else editorRef.current?.commands.focus(pos ?? "end");
  };
  const onScrollbar = (target: HTMLElement, x: number) => {
    const box = target.getBoundingClientRect();
    return target.clientWidth > 0 && target.scrollHeight > target.clientHeight && (x - box.left) * target.offsetWidth / box.width >= target.clientLeft + target.clientWidth;
  };
  /** Runs before Tauri's own title-bar handler, for which a double-click means "maximize". */
  const onSurfacePress = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if (e.detail <= 1) armed.current = locked;
    if (!locked || e.detail < 2) return;
    const target = e.target as HTMLElement;
    if (target.closest('[role="alert"]') || onScrollbar(target, e.clientX)) return;
    // Ticking twice in a row is two ticks, not a double-click on the note.
    if (target.closest('.ProseMirror li > label')) return;
    e.preventDefault();
    e.stopPropagation();
    // A lock made by the first press of this same double-click stays on.
    if (!armed.current || e.ctrlKey || e.metaKey) return;
    void unlockAt(target, e.clientX, e.clientY);
  };
  const onLockClick = (e: React.MouseEvent) => {
    // detail 0 is the keyboard, which has no double-click: it switches the lock both ways.
    if (e.detail === 0) void setLock(!locked);
    else if (e.detail === 1 && !armed.current) void setLock(true);
    else if (e.detail === 1) {
      // Only a double-click unlocks. A click that does not become one is told so.
      window.clearTimeout(lockHintTimer.current);
      lockHintTimer.current = window.setTimeout(() => {
        setLockHint(true);
        lockHintTimer.current = window.setTimeout(() => setLockHint(false), 3000);
      }, 500);
    }
  };
  const blockWhenLocked = (e: React.DragEvent) => {
    if (!locked) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "none";
  };
  /** Text that is not editable would follow its links inside this window. Ctrl+click still opens them. */
  const blockLockedLink = (e: React.MouseEvent) => {
    if (locked && (e.target as HTMLElement).closest("a")) e.preventDefault();
  };
  const pinned = Boolean(note?.desk);
  /** Opens the settings popup beside the note, or closes it. The backend owns that window.
   *  Pressing the button takes the focus from an open popup, which closes it before the
   *  click arrives; so what the press means is decided when the pointer goes down. */
  const panelOpenAtPress = useRef(false);
  const togglePanel = (byPointer: boolean) => {
    const wasOpen = byPointer ? panelOpenAtPress.current : panelOpen;
    runAction(api.notePanelToggle(id, !wasOpen).then((open) => { if (!open) setPanelOpen(false); }));
  };

  const color = note?.color ?? "yellow";
  const opacity = loadFailed ? 100 : backgroundOpacity(note);
  const transparent = opacity < 100;
  const hideBackground = Boolean(note?.bgTransparent && !loadFailed);
  const hasBg = !hideBackground && Boolean(effectiveBackground(note));
  const canPresent = Boolean(note || loadFailed);
  const generation = readNoteGeneration();
  useLayoutEffect(() => {
    if (!themeVersion || !canPresent || !surfaceRef.current) return;
    let disposed = false;
    const controller = new AbortController();
    const computed = getComputedStyle(surfaceRef.current).backgroundColor;
    const channels = computed.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
    const rgb = channels ? channels.slice(1, 4).map(Number) : [255, 247, 209];
    // Serialize native surface changes so an older theme/transparency update cannot
    // arrive last. A hidden WebView need not produce animation frames to become ready.
    const next = surfaceQueue.current.catch(() => {}).then(async () => {
      await flushListening.current?.promise;
      if (disposed || controller.signal.aborted) return;
      // A transient native controller failure during boot must not strand a hidden
      // window behind an inaccessible retry button. Back off over several seconds
      // and cancel immediately on unmount, state updates, or generation changes.
      await retryWithBackoff(async () => {
        if (disposed || readNoteGeneration() !== generation) throw new RetryAbortedError();
        await invoke("note_surface_ready", { generation, color: transparent ? null : rgb });
      }, {
        delays: SURFACE_READY_RETRY_DELAYS,
        signal: controller.signal,
      });
      if (!disposed && readNoteGeneration() === generation) setSurfaceError(null);
    });
    surfaceQueue.current = next;
    void next.catch((error) => {
      if (!disposed && !isRetryAborted(error) && readNoteGeneration() === generation) {
        setSurfaceError(errorText(error));
      }
    });
    return () => { disposed = true; controller.abort(); };
  }, [themeVersion, canPresent, color, transparent, surfaceRetry, generation]);
  return (
    <div
      ref={surfaceRef}
      data-note-surface
      role="main"
      className={`${styles.note} ${hasBg ? styles.hasBg : ""} ${transparent ? styles.clearSurface : ""} ${hideBackground ? styles.transparent : ""} ${active || panelOpen ? "" : styles.inactive} ${locked ? styles.locked : ""}`}
      data-edit-locked={locked || undefined}
      inert={frozen}
      aria-busy={frozen}
      style={noteColorStyle(color)}
      onMouseDownCapture={onSurfacePress}
      onClickCapture={blockLockedLink}
      onAuxClickCapture={blockLockedLink}
      onDragOverCapture={blockWhenLocked}
      onDropCapture={blockWhenLocked}
      onMouseDown={() => {
        if (imgMenu) setImgMenu(null);
      }}
    >
      {!hideBackground && <BackgroundLayer note={note} opacity={opacity} />}
      <div className={styles.bar} data-tauri-drag-region title={locked ? t("note.lockedTip") : snap ? t("note.snapHint") : undefined} onDoubleClick={(e) => e.preventDefault()}>
        {/* The field is only as wide as its text, so the rest of the bar stays free for dragging. */}
        <span className={styles.titleBox} data-value={title || (locked ? "" : t("note.titlePlaceholder"))} data-empty={!title || undefined} data-tauri-drag-region={locked || undefined} title={title || undefined}>
          <input
            className={styles.title}
            size={1}
            value={title}
            disabled={frozen || !ready.current}
            readOnly={locked}
            tabIndex={locked ? -1 : undefined}
            aria-label={t("note.titleLabel")}
            placeholder={locked ? "" : t("note.titlePlaceholder")}
            maxLength={100}
            spellCheck={false}
            onChange={(e) => {
              setTitle(e.target.value);
              saveTitle(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                editorRef.current?.commands.focus("start");
              }
            }}
          />
        </span>
        <span className={styles.spacer} data-tauri-drag-region />
        {!locked && (pinned || note?.alwaysOnTop) && (
          <span className={styles.chip} data-tauri-drag-region data-note-place={pinned ? "desk" : "top"}
            title={t(pinned ? "note.panel.placeDeskHint" : "note.panel.placeTopHint")}>
            <Icon name={pinned ? "desk" : "top"} size={13} />
            <span>{t(pinned ? "note.panel.placeDesk" : "note.panel.placeTop")}</span>
          </span>
        )}
        <button type="button" className={styles.lock} disabled={!note} aria-pressed={locked}
          title={t(locked ? "note.lockedTip" : "note.lockTip")} aria-label={t("note.lock")} onClick={onLockClick}>
          <Icon name={locked ? "lock" : "unlock"} />
        </button>
        {!locked && <>
        {/* The list of every note, hidden ones included: people looked for it on the note itself. */}
        <button type="button" className={styles.library} title={t("note.library")} aria-label={t("note.library")}
          onClick={() => runAction(api.openPanel("library"))}>
          <Icon name="library" />
        </button>
        <button
          type="button"
          className={styles.settings}
          title={t("note.settingsTip")}
          aria-label={t("note.settingsTip")}
          aria-haspopup="dialog"
          aria-expanded={panelOpen}
          disabled={!note}
          onPointerDown={() => { panelOpenAtPress.current = panelOpen; }}
          onClick={(e) => togglePanel(e.detail > 0)}
        >
          <Icon name="settings" />
          <span>{t("note.settings")}</span>
        </button>
        <button type="button" title={t("note.hideTip")} aria-label={t("note.hideTip")} onClick={hide}><Icon name="close" /></button>
        </>}
      </div>

      {/* The failed save comes first: of several messages, its Retry must never be the one squeezed out. */}
      {saveError && (
        <NoteAlert message={saveError}>
          <button type="button" className={styles.primary} onClick={() => void (async () => {
            if (!ready.current) await reloadRef.current?.();
            await flush();
            setSaveError(null);
          })().catch((error) => setSaveError(saveFailure(error)))}>{t("note.retrySave")}</button>
        </NoteAlert>
      )}
      {actionError && (
        <NoteAlert message={actionError}>
          <button type="button" onClick={() => setActionError(null)}>{t("common.dismiss")}</button>
        </NoteAlert>
      )}
      {surfaceError && (
        <NoteAlert message={surfaceError}>
          <button type="button" className={styles.primary} onClick={() => setSurfaceRetry((previous) => previous + 1)}>{t("common.retry")}</button>
        </NoteAlert>
      )}
      {imageFailures.length > 0 && (
        <NoteAlert message={imageFailures.map((key) => t("note.uploadFailed", { name: key.split(":").slice(1).join(":") })).join(" · ")}>
          <button type="button" className={styles.primary} onClick={() => void session.retryTasks().then(() => flush()).catch(() => {}).finally(() => setImageFailures(session.failedTasks))}>{t("note.retryImages")}</button>
          <button type="button" onClick={() => { session.discardFailedTasks(); setImageFailures([]); setSaveError(null); }}>{t("note.discardImages")}</button>
        </NoteAlert>
      )}
      {/* Background persistence must not insert/remove a row above the editor on
          each keystroke. Only a close/flush that freezes editing needs progress. */}
      {frozen && <div className={styles.saveState} role="status">{t("note.saving")}</div>}
      {draftRecovered && !frozen && <div className={styles.saveState} role="status">{t("note.draftRecovered")}</div>}
      {/* Laid over the first lines, so they do not move while it shows. */}
      {locked && lockHint && (
        <div className={styles.lockHint}>
          <div className={styles.saveState} role="status">{t("note.lockedTip")}</div>
        </div>
      )}

      {imgMenu && (
        <div className={`${styles.menu} ${styles.imgMenu}`} style={{ left: imgMenu.x, top: imgMenu.y }} onMouseDown={(e) => e.stopPropagation()}>
          <button type="button" className={styles.mi} onClick={() => imageToBackground(false)}>{t("note.img.setBackground")}</button>
          <button type="button" className={styles.mi} onClick={() => imageToBackground(true)}>{t("note.img.moveToBackground")}</button>
        </div>
      )}

      <EditorContent editor={editor} className={styles.body} onContextMenu={onBodyContextMenu} />
      {editor && !locked && <Toolbar editor={editor} plainPaper={!hasBg} />}
      {note && !locked && <ItemShelf noteId={id} onError={setActionError} />}
    </div>
  );
}
