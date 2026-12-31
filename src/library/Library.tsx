import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { t, useT, type Key } from "../i18n";
import { blobUrl, libraryApi, type NoteSummary, type NoteFilter, type NoteSort, type NoteBatchAction } from "../lib/api";
import { isComposingKey } from "../lib/keyboard";
import { usePagedList } from "../lib/usePagedList";
import { useSelection } from "../lib/useSelection";
import { SelectionBar } from "../lib/SelectionBar";
import { ConfirmDialog } from "../lib/ConfirmDialog";
import { LatestOnly } from "../lib/latestOnly";
import { relativeTime } from "../lib/format";
import styles from "./Library.module.css";
import { noteBar, noteColorStyle, notePaper } from "../lib/colors";
import { errorText } from "../lib/errors";
import { Icon, type IconName } from "../lib/Icon";
import { Pebbles } from "../lib/Pebbles";

const FILTERS: { id: NoteFilter; label: Key; icon: IconName }[] = [
  { id: "all", label: "library.filter.all", icon: "all" },
  { id: "desktop", label: "library.filter.desktop", icon: "window" },
  { id: "hidden", label: "library.filter.hidden", icon: "hide" },
  { id: "trash", label: "library.filter.trash", icon: "trash" },
];

/** A pending permanent deletion. `single` is set when one card's own button asked for it. */
type Confirmation = { ids: number[]; all: boolean; single?: { name: string; opener: HTMLElement } };

/** The dialog names the note on one line, even when its first text line is a whole paragraph. */
const clipName = (name: string) => name.length > 80 ? `${name.slice(0, 79)}…` : name;

/** Note paper colour, with a calm hint of the background image when the note has one. */
function cardBackground(note: NoteSummary): string {
  const paper = notePaper(note.color);
  const bg = note.bgHash && !note.bgTransparent
    ? { hash: note.bgHash, tint: note.bgTint, pos: note.bgPos }
    : null;
  if (!bg?.hash) return paper;
  // Cards are small and text-dense, so the image stays fainter than on the desktop note.
  const veil = `color-mix(in srgb, ${paper} ${Math.max(bg.tint, 74)}%, transparent)`;
  return `linear-gradient(${veil}, ${veil}), url("${blobUrl("thumb", bg.hash)}") 50% ${bg.pos}% / cover no-repeat, ${paper}`;
}

function NoteCard({ note, allHidden, onError, onNotice, current, selectionMode, checked, locked, onChoose, purging, onPurge }: {
  note: NoteSummary; allHidden: boolean; onError: (e: unknown) => void; onNotice: (done: NoteBatchAction | null) => void;
  /** The one card of the list that Tab stops on; arrow keys move it. */
  current: boolean; selectionMode: boolean; checked: boolean; locked: boolean; onChoose: (range?: boolean, additive?: boolean) => void;
  purging: boolean; onPurge: (name: string, opener: HTMLElement) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [renamePending, setRenamePending] = useState(false);
  const [draft, setDraft] = useState(note.title);
  const [actionPending, setActionPending] = useState(false);
  const actionActive = useRef(false);
  const card = useRef<HTMLElement>(null);
  const renameActive = useRef(false);
  const renameFailed = useRef(false);
  const renameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (renaming && !renamePending && document.activeElement === document.body) renameInput.current?.focus();
  }, [renaming, renamePending]);
  const lines = (note.contentText || "").split("\n").filter((l) => l.trim());
  // Explicit title first; otherwise the first text line; otherwise describe the content.
  const imageOnly = !note.title && !lines.length && note.imageCount > 0;
  const heading = note.title || lines[0] || (imageOnly ? t("library.imageNote", { n: note.imageCount }) : null);
  const name = heading ?? t("library.untitled");
  const body = note.title ? lines : lines.slice(1);
  const inTrash = note.deletedAt !== null;
  // Attached notes stay behind the icons even during "hide all".
  const attached = note.visible && Boolean(note.desk);
  // "Hide all" keeps visible = 1 (so "show all" can bring the same set back) but nothing is on screen.
  const onDesktop = attached || (note.visible && !allHidden);
  const badge = attached ? t("library.badge.desk") : onDesktop ? t("library.badge.desktop") : t("library.badge.hidden");
  const tabStop = current ? 0 : -1;
  const run = async (work: () => Promise<unknown>, done?: NoteBatchAction) => {
    if (actionActive.current) return;
    actionActive.current = true;
    // A button that disables drops the focus: the card takes it first and passes it on if it leaves the list.
    if (card.current?.contains(document.activeElement)) card.current.focus();
    setActionPending(true);
    onNotice(null);
    try {
      await work();
      if (done) onNotice(done);
    } catch (error) { onError(error); }
    finally {
      actionActive.current = false;
      setActionPending(false);
    }
  };
  const startRename = () => {
    renameActive.current = true;
    renameFailed.current = false;
    setDraft(note.title);
    setRenaming(true);
  };
  const finishRename = () => {
    setRenaming(false);
    // Once the field is gone. A click or Tab that ended the edit keeps its own destination.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) card.current?.focus();
    });
  };
  const commitRename = async () => {
    if (!renameActive.current) return;
    renameActive.current = false;
    if (draft.trim() === note.title) { finishRename(); return; }
    renameFailed.current = false;
    setRenamePending(true);
    try {
      await libraryApi.rename(note.id, draft);
      finishRename();
    } catch (error) {
      // Keep the attempted title available for retry instead of discarding it.
      renameActive.current = true;
      renameFailed.current = true;
      onError(error);
    } finally { setRenamePending(false); }
  };

  return (
    <article
      ref={card}
      data-note-id={note.id}
      className={`${styles.card} ${selectionMode ? styles.selectable : ""} ${checked ? styles.checked : ""} ${purging ? styles.purging : ""}`}
      tabIndex={tabStop}
      aria-busy={actionPending}
      aria-label={name}
      style={{ ...noteColorStyle(note.color), background: cardBackground(note), borderTopColor: noteBar(note.color) }}
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest("button, input, label") && (selectionMode || e.ctrlKey || e.metaKey || e.shiftKey)) {
          e.preventDefault();
          e.currentTarget.focus();
        }
      }}
      onClick={(e) => {
        if (!locked && !(e.target as HTMLElement).closest("button, input, label") && (selectionMode || e.ctrlKey || e.metaKey || e.shiftKey)) onChoose(e.shiftKey, e.ctrlKey || e.metaKey);
      }}
      onDoubleClick={(e) => {
        if (!locked && !selectionMode && !e.ctrlKey && !e.metaKey && !e.shiftKey && !inTrash && !(e.target as HTMLElement).closest("button, input, label")) void run(() => libraryApi.show(note.id));
      }}
      title={inTrash || selectionMode ? undefined : t("library.doubleClickTip")}
      onKeyDown={(e) => {
        // Keys typed into the title field belong to the field.
        if (locked || isComposingKey(e.nativeEvent) || (e.target as Element).matches("input:not([type=checkbox])")) return;
        const onCard = e.target === e.currentTarget;
        if (onCard && (e.key === " " || (selectionMode && e.key === "Enter"))) {
          e.preventDefault(); onChoose(e.shiftKey, e.ctrlKey || e.metaKey); return;
        }
        // While selecting, Delete acts on the selection only (handled by the list).
        if (selectionMode || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
        if (e.key === "Enter" && onCard && !inTrash) {
          e.preventDefault();
          void run(() => libraryApi.show(note.id));
        } else if (e.key === "F2" && !inTrash && !renaming && !actionPending) {
          e.preventDefault();
          startRename();
        } else if (e.key === "Delete" && !e.repeat && !actionPending) {
          e.preventDefault();
          if (inTrash) onPurge(name, e.currentTarget);
          else void run(() => libraryApi.trash(note.id), "trash");
        }
      }}
    >
      {selectionMode && <label className={styles.selectionCheck}>
        <input type="checkbox" tabIndex={tabStop} checked={checked} disabled={locked} aria-label={t("selection.note", { name })}
          onChange={(event) => {
            const native = event.nativeEvent as MouseEvent;
            onChoose(native.shiftKey, native.ctrlKey || native.metaKey);
          }} />
        <Icon name="check" size={12} />
      </label>}
      {renaming ? (
        <input
          ref={renameInput}
          className={styles.rename}
          autoFocus
          disabled={renamePending}
          aria-busy={renamePending}
          value={draft}
          maxLength={100}
          placeholder={t("library.titlePlaceholder")}
          aria-label={t("library.rename")}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => { renameFailed.current = false; setDraft(e.target.value); }}
          onBlur={() => { if (!renameFailed.current) void commitRename(); }}
          onKeyDown={(e) => {
            if (isComposingKey(e.nativeEvent)) return;
            if (e.key === "Enter") { e.preventDefault(); commitRename(); }
            if (e.key === "Escape") {
              e.preventDefault();
              renameActive.current = false;
              setDraft(note.title);
              finishRename();
            }
          }}
        />
      ) : (
        <h3 className={note.title ? "" : styles.derived} title={name}>
          {imageOnly && <Icon name="image" />}
          <span className={heading ? undefined : styles.untitled}>{name}</span>
        </h3>
      )}
      {note.images.length > 0 && (
        <div className={styles.thumbs}>
          {note.images.slice(0, 3).map((h) => (
            <img key={h} src={blobUrl("thumb", h)} alt="" draggable={false} />
          ))}
        </div>
      )}
      <p>{body.join("\n")}</p>
      <footer>
        <span>{relativeTime(note.updatedAt)}</span>
        {!inTrash && <span className={onDesktop ? styles.badgeOn : styles.badge} title={badge}>
          {attached && <Icon name="desk" size={12} />}
          <span>{badge}</span>
        </span>}
        {!selectionMode && <fieldset className={styles.actions} disabled={locked}>
          {inTrash ? (
            <>
              <button type="button" tabIndex={tabStop} disabled={actionPending} onClick={() => void run(() => libraryApi.restore(note.id), "restore")}>{t("library.restore")}</button>
              <button type="button" tabIndex={tabStop} className={styles.danger} disabled={actionPending} onClick={(e) => onPurge(name, e.currentTarget)}>{t("library.purge")}</button>
            </>
          ) : (
            <>
              {attached ? (
                // Its main action is a word; the rest are icons so that all four stay on one line.
                <>
                  <button type="button" tabIndex={tabStop} title={t("library.detachTip")} disabled={actionPending} onClick={() => void run(() => libraryApi.show(note.id))}>{t("library.detach")}</button>
                  <button type="button" tabIndex={tabStop} className={styles.iconAction} aria-label={t("library.hide")} title={t("library.hide")} disabled={actionPending} onClick={() => void run(() => libraryApi.hide(note.id))}><Icon name="hide" /></button>
                </>
              ) : onDesktop ? (
                <button type="button" tabIndex={tabStop} disabled={actionPending} onClick={() => void run(() => libraryApi.hide(note.id))}>{t("library.hide")}</button>
              ) : (
                <button type="button" tabIndex={tabStop} disabled={actionPending} onClick={() => void run(() => libraryApi.show(note.id))}>{t("library.show")}</button>
              )}
              <button type="button" tabIndex={tabStop} className={styles.iconAction} title={t("library.rename")} aria-label={t("library.rename")} disabled={renaming || actionPending} onClick={startRename}>
                <Icon name="edit" />
              </button>
              <button type="button" tabIndex={tabStop} className={styles.iconAction} aria-label={t("library.toTrash")} title={t("library.toTrash")} disabled={actionPending} onClick={() => void run(() => libraryApi.trash(note.id), "trash")}><Icon name="trash" /></button>
            </>
          )}
        </fieldset>}
      </footer>
    </article>
  );
}

export default function Library() {
  useT();
  const [filter, setFilter] = useState<NoteFilter>("all");
  const [sort, setSort] = useState<NoteSort>("updated");
  const [query, setQuery] = useState("");
  const scope = JSON.stringify([filter, query, sort]);
  // Searches start at once; while one runs, only the newest input waits (PRD-0.2 B-06).
  const searchGate = useRef<LatestOnly | null>(null);
  searchGate.current ??= new LatestOnly();
  const list = usePagedList(
    scope,
    (offset, limit) => searchGate.current!.run(() => libraryApi.page(filter, query, sort, offset, limit)),
  );
  const notes = list.items;
  const loading = list.loading;
  const listError = list.error;
  const { nextOffset, controller } = list;
  const [allHidden, setAllHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const focusedCard = useRef<{ id: number; index: number; scope: string } | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const cursorId = notes.some((note) => note.id === cursor) ? cursor : notes[0]?.id;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const selection = useSelection(scope, notes.map((note) => note.id), !loading && !listError);
  const [bulkBusy, setBulkBusy] = useState(false);
  const bulkRunning = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  useEffect(() => { setConfirmation(null); setNotice(null); }, [scope]);
  const cardElement = (id: number | undefined) => grid.current?.querySelector<HTMLElement>(`[data-note-id="${id}"]`);
  const cursorCard = () => grid.current?.querySelector<HTMLElement>('[data-note-id][tabindex="0"]');
  /** After a confirmed deletion: the next card at the same place, the previous one at the end, else search. */
  const focusAfterRemoval = (removed: Set<number>, index: number) => {
    const rest = notes.filter((note) => !removed.has(note.id));
    (cardElement(rest[Math.min(index, rest.length - 1)]?.id) ?? search.current)?.focus();
  };
  const runBatch = async (action: NoteBatchAction, ids = [...selection.ids]) => {
    if (bulkRunning.current || !ids.length) return;
    bulkRunning.current = true;
    setBulkBusy(true);
    setError(null);
    setNotice(null);
    const affected = new Set(ids);
    const first = notes.findIndex((note) => affected.has(note.id));
    // The bar's buttons and the check boxes disable while busy, so a card holds the focus
    // (and passes it on if it leaves the list). A confirmed deletion moves it afterwards.
    if (action !== "purge") (document.activeElement?.closest<HTMLElement>("[data-note-id]") ?? cardElement(notes[first]?.id))?.focus();
    try {
      const result = await libraryApi.bulk(ids, action);
      selection.remove(result.completed);
      if (result.failed.length) setError(t("selection.partial", { done: result.completed.length, failed: result.failed.length }) + " " + result.failed[0].error);
      else setNotice(t(`library.done.${action}`, { n: result.completed.length }));
      if (action === "purge") {
        flushSync(() => { setBulkBusy(false); setConfirmation(null); });
        focusAfterRemoval(new Set(result.completed), Math.max(0, first));
      }
      reload();
    } catch (error) {
      // Enabled again before the dialog hands the focus back to the button that opened it.
      flushSync(() => { setBulkBusy(false); setError(errorText(error)); });
      setConfirmation(null);
    } finally { bulkRunning.current = false; setBulkBusy(false); }
  };
  const purgeNote = async (id: number, opener: HTMLElement) => {
    if (bulkRunning.current) return;
    bulkRunning.current = true;
    setBulkBusy(true);
    setError(null);
    setNotice(null);
    const index = notes.findIndex((note) => note.id === id);
    try {
      await libraryApi.purge(id);
      flushSync(() => { setBulkBusy(false); setConfirmation(null); setNotice(t("library.done.purge", { n: 1 })); });
      focusAfterRemoval(new Set([id]), index);
      reload();
    } catch (error) {
      // The card's buttons are disabled while busy: enable them before handing the focus back.
      flushSync(() => { setBulkBusy(false); setError(errorText(error)); });
      opener.focus();
      setConfirmation(null);
    } finally { bulkRunning.current = false; }
  };
  const confirmEmptyTrash = async (opener: HTMLElement) => {
    if (bulkRunning.current) return;
    bulkRunning.current = true;
    setBulkBusy(true);
    setError(null);
    try {
      const ids = await libraryApi.trashIds();
      if (currentScope.current !== scope) return;
      // The button disabled while counting and dropped the focus; the dialog returns it there on Cancel.
      flushSync(() => setBulkBusy(false));
      if (document.activeElement === document.body) opener.focus();
      if (ids.length) setConfirmation({ ids, all: true });
      else setNotice(t("library.emptyTrash"));
    } catch (error) { setError(errorText(error)); }
    finally { bulkRunning.current = false; setBulkBusy(false); }
  };
  useEffect(() => {
    const inside = (target: EventTarget | null) => target instanceof Element
      && Boolean(grid.current?.contains(target) && target.closest("[data-note-id]"));
    const focus = (event: FocusEvent) => {
      if (event.target !== document.body && !inside(event.target)) focusedCard.current = null;
    };
    const pointer = (event: PointerEvent) => { if (!inside(event.target)) focusedCard.current = null; };
    const blur = () => { focusedCard.current = null; };
    document.addEventListener("focusin", focus);
    document.addEventListener("pointerdown", pointer);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("focusin", focus);
      document.removeEventListener("pointerdown", pointer);
      window.removeEventListener("blur", blur);
    };
  }, []);
  useEffect(() => {
    const owner = focusedCard.current;
    if (!owner) return;
    if (owner.scope !== scope) { focusedCard.current = null; return; }
    const index = notes.findIndex((note) => note.id === owner.id);
    if (index >= 0) { owner.index = index; return; }
    if (loading) return;
    focusedCard.current = null;
    // Refresh can remove a focused card after its native command has already settled.
    if (document.activeElement !== document.body) return;
    const next = grid.current?.children[Math.min(owner.index, notes.length - 1)] as HTMLElement | undefined;
    (next ?? search.current)?.focus();
  }, [notes, loading, scope]);
  const wasSelecting = useRef(false);
  useEffect(() => {
    if (wasSelecting.current === selection.active) return;
    wasSelecting.current = selection.active;
    // The bar's button that switched the mode is gone: the first card (or the cursor card) takes over.
    if (document.activeElement !== document.body) return;
    (selection.active ? grid.current?.querySelector<HTMLElement>("[data-note-id]") : cursorCard())?.focus();
  }, [selection.active]);
  const moveCursor = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (isComposingKey(event.nativeEvent) || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || target.matches("input:not([type=checkbox])")) return;
    const cards = [...event.currentTarget.children] as HTMLElement[];
    const from = cards.indexOf(target.closest("[data-note-id]") as HTMLElement);
    if (from < 0) return;
    // Columns as laid out: the cards that share the first row's top edge.
    const columns = cards.filter((card) => card.offsetTop === cards[0].offsetTop).length;
    const last = cards.length - 1;
    // A page is the rows in view; the window scrolls on the narrow layout, the list on the wide one.
    const gap = parseFloat(getComputedStyle(event.currentTarget).rowGap) || 0;
    const view = Math.min(event.currentTarget.clientHeight, event.currentTarget.closest(`.${styles.root}`)!.clientHeight);
    const page = Math.max(1, Math.floor((view + gap) / (cards[0].offsetHeight + gap))) * columns;
    const steps: Record<string, number> = {
      ArrowLeft: from - 1, ArrowRight: from + 1, ArrowUp: from - columns, ArrowDown: from + columns, Home: 0, End: last,
      // Paging keeps the column and stops at the first or last row.
      PageUp: from >= page ? from - page : from % columns,
      PageDown: from + page <= last ? from + page : last - ((last - from) % columns),
    };
    let to = steps[event.key];
    if (to === undefined) return;
    event.preventDefault();
    // Down into a shorter last row lands on its last card.
    if (event.key === "ArrowDown" && to > last && Math.floor(from / columns) < Math.floor(last / columns)) to = last;
    // "nearest" honours the room kept for the notice at the bottom.
    cards[to]?.focus({ preventScroll: true });
    cards[to]?.scrollIntoView({ block: "nearest" });
  };

  const reload = useCallback(() => {
    void controller.refresh();
    libraryApi.allHidden().then(setAllHidden).catch(() => {});
  }, [controller]);

  useEffect(() => {
    libraryApi.allHidden().then(setAllHidden).catch(() => {});
  }, []);

  useEffect(() => {
    let timer: number | undefined;
    const reloadSoon = () => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => { timer = undefined; reload(); }, 150);
    };
    const offs = [listen("note://changed", reloadSoon), listen("notes://all-hidden", reloadSoon)];
    return () => {
      window.clearTimeout(timer);
      offs.forEach((off) => void off.then((f) => f()));
    };
  }, [reload]);

  return (
    <div className={styles.root} onKeyDown={(event) => {
      if (isComposingKey(event.nativeEvent) || confirmation || bulkBusy || (event.target as HTMLElement).closest("input:not([type=checkbox]), textarea, select, [contenteditable=true]")) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") { event.preventDefault(); selection.all(); }
      if (event.key === "Escape" && selection.active) { event.preventDefault(); selection.finish(); }
      if (event.key === "Delete" && selection.ids.size) {
        event.preventDefault();
        if (filter === "trash") setConfirmation({ ids: [...selection.ids], all: false });
        else void runBatch("trash");
      }
    }}>
      <aside className={styles.side}>
        <button type="button" className={styles.primary} onClick={() => libraryApi.create().catch((e) => setError(errorText(e)))}>
          <Icon name="plus" />{t("library.new")}
        </button>
        {FILTERS.map((f) => (
          <button key={f.id} type="button" aria-current={filter === f.id ? "page" : undefined} className={filter === f.id ? styles.on : ""} onClick={() => setFilter(f.id)}>
            <Icon name={f.icon} /><span>{t(f.label)}</span>
          </button>
        ))}
        {filter === "trash" && <p className={styles.hint}>{t("library.trashHint")}</p>}
        <button type="button" className={styles.settings} onClick={() => libraryApi.openPanel("settings").catch((e) => setError(errorText(e)))}>
          <Icon name="settings" /><span>{t("library.settings")}</span>
        </button>
      </aside>

      <main className={styles.main}>
        <header className={styles.head}>
          <label className={styles.search}>
            <Icon name="search" />
            <input ref={search} autoFocus aria-label={t("library.search")} value={query} placeholder={t("library.search")} onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
          </label>
          <select aria-label={t("library.sort")} value={sort} onChange={(e) => setSort(e.target.value as NoteSort)}>
            <option value="updated">{t("library.sort.updated")}</option>
            <option value="created">{t("library.sort.created")}</option>
            <option value="color">{t("library.sort.color")}</option>
          </select>
        </header>
        <SelectionBar className={`${styles.selectionBar} ${selection.active ? styles.selecting : ""}`} selection={selection} available={notes.length} busy={bulkBusy}
          returnFocus={() => cursorCard()?.focus()}
          extra={filter === "trash" && <button type="button" data-danger disabled={bulkBusy} onClick={(e) => void confirmEmptyTrash(e.currentTarget)}>{t("library.emptyTrashAction")}</button>}>
          {filter === "trash" ? <>
            <button type="button" onClick={() => void runBatch("restore")}>{t("selection.restore")}</button>
            <button type="button" data-danger onClick={() => setConfirmation({ ids: [...selection.ids], all: false })}>{t("selection.purge")}</button>
          </> : <>
            <button type="button" onClick={() => void runBatch("show")}>{t("selection.show")}</button>
            <button type="button" onClick={() => void runBatch("hide")}>{t("selection.hide")}</button>
            <button type="button" data-danger onClick={() => void runBatch("trash")}>{t("selection.trash")}</button>
          </>}
        </SelectionBar>
        {notice && <p className={styles.notice} role="status">{notice}</p>}
        {error && (
          <div className={styles.error} role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)}>{t("common.dismiss")}</button>
          </div>
        )}
        {listError && <div className={styles.error} role="alert"><span>{listError}</span><button type="button" onClick={reload}>{t("common.retry")}</button></div>}
        {notes.length === 0 && !loading && !listError ? (
          filter === "desktop" || filter === "hidden" ? (
            // Say which filter hides the notes and offer the way back (PRD-0.2 D-05).
            <div className={styles.empty}>
              <p>{query ? t("library.emptyFiltered") : filter === "desktop" ? t("library.emptyOpen") : t("library.emptyHidden")}</p>
              <button type="button" className={styles.emptyAction} onClick={() => setFilter("all")}>{t("library.showAll")}</button>
            </div>
          ) : filter === "all" && !query ? (
            // A first-time empty library offers the next step instead of only describing it.
            <div className={styles.firstRun}>
              <Pebbles />
              <p>{t("library.empty")}</p>
              <button type="button" className={styles.emptyAction} onClick={() => libraryApi.create().catch((e) => setError(errorText(e)))}>
                <Icon name="plus" />{t("library.new")}
              </button>
            </div>
          ) : (
            <div className={styles.empty}>
              <p>{query ? t("common.noResults") : t("library.emptyTrash")}</p>
              {query && (
                <button type="button" className={styles.emptyAction} onClick={() => setQuery("")}>{t("library.clearSearch")}</button>
              )}
            </div>
          )
        ) : (
          <div ref={grid} className={styles.grid} aria-busy={loading} onKeyDown={moveCursor} onFocusCapture={(event) => {
            const card = (event.target as Element).closest<HTMLElement>("[data-note-id]");
            if (!card) return;
            const id = Number(card.dataset.noteId);
            focusedCard.current = { id, index: notes.findIndex((note) => note.id === id), scope };
            setCursor(id);
          }}>
            {notes.map((n) => (
              <NoteCard key={n.id} note={n} allHidden={allHidden} current={n.id === cursorId} onError={(e) => setError(errorText(e))}
                onNotice={(done) => setNotice(done && t(`library.done.${done}`, { n: 1 }))}
                selectionMode={selection.active} checked={selection.ids.has(n.id)} locked={bulkBusy}
                onChoose={(range, additive) => selection.choose(n.id, range, additive)}
                purging={Boolean(confirmation?.single) && confirmation?.ids[0] === n.id}
                onPurge={(name, opener) => setConfirmation({ ids: [n.id], all: false, single: { name, opener } })} />
            ))}
          </div>
        )}
        {loading && <p className={styles.status} role="status">{t("common.loading")}</p>}
        {nextOffset !== null && <button type="button" className={styles.moreButton} disabled={loading} onClick={() => void controller.loadMore()}>{t("common.loadMore")}</button>}
      </main>
      {confirmation && (
        // The second click of a double click lands on the dialog that just opened: it never answers it.
        <div className={styles.dialogHost} onClickCapture={(event) => { if (event.detail > 1) event.stopPropagation(); }}>
          <ConfirmDialog title={t(confirmation.all ? "library.emptyTrashAction" : "selection.purge")}
            message={(confirmation.single ? `${clipName(confirmation.single.name)}\n` : "")
              + t(confirmation.all ? "library.emptyTrashConfirm" : "selection.purgeConfirm", { n: confirmation.ids.length })}
            confirmLabel={t("selection.purgeCount", { n: confirmation.ids.length })} busy={bulkBusy}
            onCancel={() => {
              // The card keeps its button row while the dialog is open, so the opener can take the focus.
              confirmation.single?.opener.focus();
              setConfirmation(null);
            }}
            onConfirm={() => confirmation.single
              ? void purgeNote(confirmation.ids[0], confirmation.single.opener)
              : void runBatch("purge", confirmation.ids)} />
        </div>
      )}
    </div>
  );
}
