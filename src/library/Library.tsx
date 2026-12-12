import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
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
import { TrashIcon } from "../lib/TrashIcon";
import { noteBar, noteColorStyle, notePaper } from "../lib/colors";
import { errorText } from "../lib/errors";
import { IconLabel } from "../lib/IconLabel";
import { NavIcon, type NavIconKind } from "../lib/NavIcon";

const FILTERS: { id: NoteFilter; label: Key; icon?: NavIconKind }[] = [
  { id: "all", label: "library.filter.all", icon: "all" },
  { id: "desktop", label: "library.filter.desktop", icon: "open" },
  { id: "hidden", label: "library.filter.hidden", icon: "hidden" },
  { id: "trash", label: "library.filter.trash" },
];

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

function NoteCard({ note, allHidden, onError, onActionSettled, selectionMode, checked, locked, onChoose }: {
  note: NoteSummary; allHidden: boolean; onError: (e: unknown) => void; onActionSettled: (id: number) => void;
  selectionMode: boolean; checked: boolean; locked: boolean; onChoose: (range?: boolean, additive?: boolean) => void;
}) {
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renamePending, setRenamePending] = useState(false);
  const [draft, setDraft] = useState(note.title);
  const [actionPending, setActionPending] = useState(false);
  const actionActive = useRef(false);
  const card = useRef<HTMLElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const purgeButton = useRef<HTMLButtonElement>(null);
  const renameActive = useRef(false);
  const renameFailed = useRef(false);
  const renameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (renaming && !renamePending && document.activeElement === document.body) renameInput.current?.focus();
  }, [renaming, renamePending]);
  const lines = (note.contentText || "").split("\n").filter((l) => l.trim());
  // Explicit title first; otherwise the first text line; otherwise describe the content.
  const fallback = lines[0] ?? (note.imageCount ? t("library.imageNote", { n: note.imageCount }) : null);
  const heading = note.title || fallback;
  const body = note.title ? lines : lines.slice(1);
  const inTrash = note.deletedAt !== null;
  useEffect(() => setConfirmPurge(false), [note.deletedAt]);
  // Attached notes stay behind the icons even during "hide all".
  const attached = note.visible && Boolean(note.desk);
  // "Hide all" keeps visible = 1 (so "show all" can bring the same set back) but nothing is on screen.
  const onDesktop = attached || (note.visible && !allHidden);
  const run = async (work: () => Promise<unknown>) => {
    if (actionActive.current) return;
    actionActive.current = true;
    setActionPending(true);
    try { await work(); }
    catch (error) { onError(error); }
    finally {
      actionActive.current = false;
      setActionPending(false);
      onActionSettled(note.id);
    }
  };
  const finishRename = () => {
    setRenaming(false);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) renameButton.current?.focus();
    });
  };
  const cancelPurge = () => {
    setConfirmPurge(false);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) purgeButton.current?.focus();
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
      className={`${styles.card} ${selectionMode ? styles.selectable : ""} ${checked ? styles.checked : ""}`}
      tabIndex={0}
      aria-busy={actionPending}
      aria-label={heading || t("library.untitled")}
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
      title={inTrash ? undefined : t("library.doubleClickTip")}
      onKeyDown={(e) => {
        if (isComposingKey(e.nativeEvent)) return;
        if (e.target === e.currentTarget && !locked && (e.key === " " || (selectionMode && e.key === "Enter"))) {
          e.preventDefault(); onChoose(e.shiftKey, e.ctrlKey || e.metaKey); return;
        }
        if (e.key === "Escape" && confirmPurge && !actionPending) {
          e.preventDefault();
          cancelPurge();
          return;
        }
        if (locked || e.target !== e.currentTarget || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
        if (e.key === "Enter" && !inTrash) {
          e.preventDefault();
          void run(() => libraryApi.show(note.id));
        }
      }}
    >
      {selectionMode && <label className={styles.selectionCheck}>
        <input type="checkbox" checked={checked} disabled={locked} aria-label={t("selection.note", { name: heading || t("library.untitled") })}
          onChange={(event) => {
            const native = event.nativeEvent as MouseEvent;
            onChoose(native.shiftKey, native.ctrlKey || native.metaKey);
          }} />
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
        <h3 className={note.title ? "" : styles.derived}>{heading ?? <span className={styles.untitled}>{t("library.untitled")}</span>}</h3>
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
        {!inTrash && <span className={onDesktop ? styles.badgeOn : styles.badge}>{attached ? t("library.badge.desk") : onDesktop ? t("library.badge.desktop") : t("library.badge.hidden")}</span>}
        <fieldset className={styles.actions} disabled={locked}>
          {inTrash ? (
            <>
              <button type="button" disabled={actionPending} onClick={() => void run(() => libraryApi.restore(note.id))}>{t("library.restore")}</button>
              {confirmPurge ? (
                <>
                  <button type="button" className={styles.danger} disabled={actionPending} onClick={() => void run(() => libraryApi.purge(note.id))}>{t("library.purgeConfirm")}</button>
                  <button type="button" autoFocus disabled={actionPending} onClick={cancelPurge}>{t("common.cancel")}</button>
                </>
              ) : (
                <button ref={purgeButton} type="button" disabled={actionPending} onClick={() => setConfirmPurge(true)}>{t("library.purge")}</button>
              )}
            </>
          ) : (
            <>
              {attached && (
                <button type="button" title={t("library.detachTip")} disabled={actionPending} onClick={() => void run(() => libraryApi.show(note.id))}>{t("library.detach")}</button>
              )}
              {onDesktop ? (
                <button type="button" disabled={actionPending} onClick={() => void run(() => libraryApi.hide(note.id))}>{t("library.hide")}</button>
              ) : (
                <button type="button" disabled={actionPending} onClick={() => void run(() => libraryApi.show(note.id))}>{t("library.show")}</button>
              )}
              <button
                ref={renameButton}
                type="button"
                title={t("library.rename")}
                aria-label={t("library.rename")}
                disabled={renaming || actionPending}
                onClick={() => {
                  renameActive.current = true;
                  renameFailed.current = false;
                  setDraft(note.title);
                  setRenaming(true);
                }}
              >
                ✎
              </button>
              <button type="button" aria-label={t("library.toTrash")} title={t("library.toTrash")} disabled={actionPending} onClick={() => void run(() => libraryApi.trash(note.id))}><TrashIcon color="#c62828" /></button>
            </>
          )}
        </fieldset>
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
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const selection = useSelection(scope, notes.map((note) => note.id), !loading && !listError);
  const [bulkBusy, setBulkBusy] = useState(false);
  const bulkRunning = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<{ ids: number[]; all: boolean } | null>(null);
  useEffect(() => { setConfirmation(null); setNotice(null); }, [scope]);
  const runBatch = async (action: NoteBatchAction, ids = [...selection.ids]) => {
    if (bulkRunning.current || !ids.length) return;
    bulkRunning.current = true;
    setBulkBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await libraryApi.bulk(ids, action);
      selection.remove(result.completed);
      if (result.failed.length) setError(t("selection.partial", { done: result.completed.length, failed: result.failed.length }) + " " + result.failed[0].error);
      else setNotice(t("selection.completed", { n: result.completed.length }));
      setConfirmation(null);
      reload();
    } catch (error) { setError(errorText(error)); setConfirmation(null); }
    finally { bulkRunning.current = false; setBulkBusy(false); }
  };
  const confirmEmptyTrash = async () => {
    if (bulkRunning.current) return;
    bulkRunning.current = true;
    setBulkBusy(true);
    setError(null);
    try {
      const ids = await libraryApi.trashIds();
      if (currentScope.current !== scope) return;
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
  const actionSettled = (id: number) => {
    const owner = focusedCard.current;
    if (owner?.id !== id || owner.scope !== currentScope.current || document.activeElement !== document.body) return;
    grid.current?.querySelector<HTMLElement>(`[data-note-id="${id}"]`)?.focus();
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
          <IconLabel text={t("library.new")} />
        </button>
        {FILTERS.map((f) => (
          <button key={f.id} type="button" aria-current={filter === f.id ? "page" : undefined} className={filter === f.id ? styles.on : ""} onClick={() => setFilter(f.id)}>
            {f.id === "trash" ? <><TrashIcon /> {t(f.label).replace(/🗑\s*/u, "")}</> : <>{f.icon && <NavIcon kind={f.icon} />}{t(f.label)}</>}
          </button>
        ))}
        {filter === "trash" && <p className={styles.hint}>{t("library.trashHint")}</p>}
        <button type="button" className={styles.settings} onClick={() => libraryApi.openPanel("settings").catch((e) => setError(errorText(e)))}><IconLabel text={t("library.settings")} /></button>
      </aside>

      <main className={styles.main}>
        <header className={styles.head}>
          <label className={styles.search}>
            🔍
            <input ref={search} autoFocus aria-label={t("library.search")} value={query} placeholder={t("library.search")} onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
          </label>
          <select aria-label={t("library.sort")} value={sort} onChange={(e) => setSort(e.target.value as NoteSort)}>
            <option value="updated">{t("library.sort.updated")}</option>
            <option value="created">{t("library.sort.created")}</option>
            <option value="color">{t("library.sort.color")}</option>
          </select>
        </header>
        <SelectionBar selection={selection} available={notes.length} busy={bulkBusy}
          extra={filter === "trash" && <button type="button" disabled={bulkBusy} onClick={() => void confirmEmptyTrash()}>{t("library.emptyTrashAction")}</button>}>
          {filter === "trash" ? <>
            <button type="button" onClick={() => void runBatch("restore")}>{t("selection.restore")}</button>
            <button type="button" onClick={() => setConfirmation({ ids: [...selection.ids], all: false })}>{t("selection.purge")}</button>
          </> : <>
            <button type="button" onClick={() => void runBatch("show")}>{t("selection.show")}</button>
            <button type="button" onClick={() => void runBatch("hide")}>{t("selection.hide")}</button>
            <button type="button" onClick={() => void runBatch("trash")}>{t("selection.trash")}</button>
          </>}
        </SelectionBar>
        {notice && <p className={styles.status} role="status">{notice}</p>}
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
          ) : (
            <div className={styles.empty}>
              <p>{query ? t("common.noResults") : filter === "trash" ? t("library.emptyTrash") : t("library.empty")}</p>
              {/* A first-time empty library offers the next step instead of only describing it. */}
              {!query && filter === "all" && (
                <button type="button" className={styles.emptyAction} onClick={() => libraryApi.create().catch((e) => setError(errorText(e)))}>
                  <IconLabel text={t("library.new")} />
                </button>
              )}
              {query && (
                <button type="button" className={styles.emptyAction} onClick={() => setQuery("")}>{t("library.clearSearch")}</button>
              )}
            </div>
          )
        ) : (
          <div ref={grid} className={styles.grid} aria-busy={loading} onFocusCapture={(event) => {
            const card = (event.target as Element).closest<HTMLElement>("[data-note-id]");
            if (!card) return;
            const id = Number(card.dataset.noteId);
            focusedCard.current = { id, index: notes.findIndex((note) => note.id === id), scope };
          }}>
            {notes.map((n) => (
              <NoteCard key={n.id} note={n} allHidden={allHidden} onError={(e) => setError(errorText(e))} onActionSettled={actionSettled}
                selectionMode={selection.active} checked={selection.ids.has(n.id)} locked={bulkBusy}
                onChoose={(range, additive) => selection.choose(n.id, range, additive)} />
            ))}
          </div>
        )}
        {loading && <p className={styles.status} role="status">{t("common.loading")}</p>}
        {nextOffset !== null && <button type="button" className={styles.moreButton} disabled={loading} onClick={() => void controller.loadMore()}>{t("common.loadMore")}</button>}
      </main>
      {confirmation && <ConfirmDialog title={t(confirmation.all ? "library.emptyTrashAction" : "selection.purge")}
        message={t(confirmation.all ? "library.emptyTrashConfirm" : "selection.purgeConfirm", { n: confirmation.ids.length })}
        confirmLabel={t("selection.purge")} busy={bulkBusy} onCancel={() => setConfirmation(null)}
        onConfirm={() => void runBatch("purge", confirmation.ids)} />}
    </div>
  );
}
