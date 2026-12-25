import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { t, useT, type Key } from "../i18n";
import { api, blobUrl, settingsApi, type AppSettings, type Note, type NoteColor, type NotePatch } from "../lib/api";
import { ColorPicker } from "../lib/ColorPicker";
import { contrastText, noteColorHex, notePaper } from "../lib/colors";
import { ConfirmDialog } from "../lib/ConfirmDialog";
import { errorText } from "../lib/errors";
import { uiZoom } from "../lib/theme";
import { TrashIcon } from "../lib/TrashIcon";
import { BG_POSITIONS, backgroundOpacity, effectiveBackground } from "./Background";
import { BackgroundClarity } from "./BackgroundClarity";
import { markdownForExport } from "./exportMarkdown";
import styles from "./NotePanel.module.css";

/** Design width at the 13px text size; the native window follows it (note_panel.rs). */
const WIDTH = 332;
const MAX_CHOICES = 64;

const COLORS: { id: NoteColor; name: Key }[] = [
  { id: "yellow", name: "note.color.yellow" },
  { id: "blue", name: "note.color.blue" },
  { id: "pink", name: "note.color.pink" },
  { id: "green", name: "note.color.green" },
  { id: "purple", name: "note.color.purple" },
  { id: "gray", name: "note.color.gray" },
];

type Place = "normal" | "top" | "desk";
const PLACES: { id: Place; label: Key; hint: Key; icon: keyof typeof ICONS }[] = [
  { id: "normal", label: "note.panel.placeNormal", hint: "note.panel.placeNormalHint", icon: "window" },
  { id: "top", label: "note.panel.placeTop", hint: "note.panel.placeTopHint", icon: "top" },
  { id: "desk", label: "note.panel.placeDesk", hint: "note.panel.placeDeskHint", icon: "desk" },
];

const ICONS = {
  close: "m6 6 12 12M18 6 6 18",
  plus: "M12 5v14M5 12h14",
  check: "M20 6 9 17l-5-5",
  chevron: "m6 9 6 6 6-6",
  window: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 9h18",
  top: "M5 4h14M12 20V8M7 13l5-5 5 5",
  desk: "M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 21h8M12 17v4",
  copy: "M11 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6",
  folder: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
  hide: "M9.9 9.9a3 3 0 1 0 4.2 4.2M10.7 5.1A10.4 10.4 0 0 1 12 5c7 0 10 7 10 7a13.2 13.2 0 0 1-1.7 2.7M6.6 6.6A13.5 13.5 0 0 0 2 12s3 7 10 7a9.7 9.7 0 0 0 5.4-1.6M2 2l20 20",
  fit: "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7",
  external: "M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  list: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
};

/** The tick must stay readable on every paper: light in most themes, dark in Terminal Neon, anything for a custom colour. */
const swatchStyle = (color: NoteColor) => ({ background: notePaper(color), color: contrastText(noteColorHex(color)) });

function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg className={styles.icon} aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={ICONS[name]} />
    </svg>
  );
}

function Toggle({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (next: boolean) => void }) {
  const id = useId();
  return (
    <label className={styles.toggle}>
      <span className={styles.toggleText}>
        <span id={`${id}-name`}>{label}</span>
        {hint && <small id={id}>{hint}</small>}
      </span>
      {/* Named by the first line only; the explanation is its description. */}
      <input type="checkbox" role="switch" checked={checked} aria-labelledby={`${id}-name`} aria-describedby={hint ? id : undefined} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

/** "이 메모 설정": the popup beside a note. Everything it changes is saved at once. */
export default function NotePanel({ id, themeVersion }: { id: number; themeVersion: number }) {
  useT();
  const [note, setNote] = useState<Note | null>(null);
  const [saved, setSaved] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [multi, setMulti] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** What "apply to all notes" will do once confirmed: exactly what was on screen when asked. */
  const [applyAll, setApplyAll] = useState<{ background: NonNullable<Parameters<typeof settingsApi.applyBackgroundAll>[0]>; choices: string[]; count: number } | null>(null);
  const applyAllRef = useRef<HTMLButtonElement>(null);
  const headRef = useRef<HTMLElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const footRef = useRef<HTMLElement>(null);

  const close = useCallback(() => void api.notePanelClose().catch(() => {}), []);

  useEffect(() => {
    let disposed = false;
    let request = 0;
    const load = async () => {
      const mine = ++request;
      try {
        const next = await api.noteGet(id);
        if (disposed || mine !== request) return;
        // Hidden or deleted elsewhere (library, shortcut): nothing left to edit here.
        if (!next.visible || next.deletedAt !== null) return close();
        setNote(next);
      } catch (reason) {
        if (!disposed && mine === request) setError(errorText(reason));
      }
    };
    const off = listen<{ id: number }>("note://changed", (event) => {
      if (event.payload.id === id || event.payload.id === 0) void load();
    });
    void off.then(load, load);
    return () => { disposed = true; void off.then((stop) => stop()).catch(() => {}); };
  }, [id, close]);

  useEffect(() => {
    let disposed = false;
    let changed = false;
    const apply = (settings: AppSettings) => { if (!disposed) setSaved(settings.noteBackgrounds ?? []); };
    const off = listen<AppSettings>("settings://changed", (event) => { changed = true; apply(event.payload); });
    void off.then(() => settingsApi.getAll()).then((settings) => { if (!changed) apply(settings); }).catch(() => {});
    return () => { disposed = true; void off.then((stop) => stop()).catch(() => {}); };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  // The window is as tall as its content (up to the screen); report the size whenever
  // the content changes, for example when "자세히" opens. The first report shows the window.
  const loaded = note !== null;
  useLayoutEffect(() => {
    if (!loaded || !themeVersion) return;
    let last = "";
    const fit = () => {
      const parts = [headRef.current, innerRef.current, footRef.current];
      if (parts.some((part) => !part)) return;
      const height = Math.ceil(parts.reduce((sum, part) => sum + part!.getBoundingClientRect().height, 0)) + 1;
      const width = Math.round(WIDTH * uiZoom());
      if (last === `${width}x${height}`) return;
      last = `${width}x${height}`;
      void api.notePanelFit(width, height).catch(() => {});
    };
    fit();
    const observer = new ResizeObserver(fit);
    for (const part of [headRef.current, innerRef.current, footRef.current]) if (part) observer.observe(part);
    return () => observer.disconnect();
  }, [loaded, themeVersion]);

  // The controls are disabled while a change is saved, which drops the keyboard focus.
  // Hand it back afterwards, so Space/Enter and a screen reader stay on the same control.
  const refocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (busy) return;
    const target = refocus.current;
    refocus.current = null;
    if (target?.isConnected && document.activeElement === document.body) target.focus();
  }, [busy]);

  const run = async (work: () => Promise<unknown>, done?: (result: unknown) => void) => {
    if (running.current) return;
    running.current = true;
    refocus.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    setBusy(true);
    setError(null);
    setNotice(null);
    setConfirmDelete(false);
    try {
      const result = await work();
      done?.(result);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const received = (result: unknown) => { if (result && typeof result === "object") setNote(result as Note); };
  const patch = (change: NotePatch) => run(() => api.notePatch(id, change), received);

  const activeBg = effectiveBackground(note);
  const savedChoices = note?.bgChoices?.length
    ? (note.bgHash && !note.bgChoices.includes(note.bgHash) ? [note.bgHash, ...note.bgChoices] : note.bgChoices).slice(0, MAX_CHOICES)
    : (note?.bgHash ? [note.bgHash] : []);
  const choicesKey = JSON.stringify(savedChoices);
  const [choices, setChoices] = useState<string[]>(savedChoices);
  useEffect(() => {
    const next = JSON.parse(choicesKey) as string[];
    setChoices(next);
    // A note that already draws from several images opens in that mode.
    if (next.length > 1) { setMulti(true); setMore(true); }
  }, [choicesKey]);

  if (!note) {
    return (
      <div className={styles.panel} data-note-panel aria-busy={!error}>
        {error && <p className={styles.error} role="alert">{error}</p>}
      </div>
    );
  }

  // A note keeps the images it uses even after they leave the shared gallery.
  const gallery = [...new Set([...saved, ...savedChoices])];
  const color = note.color;
  const custom = !COLORS.some((entry) => entry.id === color);
  const place: Place = note.desk ? "desk" : note.alwaysOnTop ? "top" : "normal";
  const setPlace = (next: Place) => {
    if (next === place) return;
    void run(async () => {
      if (next === "desk") return api.noteDeskAttach(id);
      if (place === "desk") await api.noteDeskDetach(id);
      return api.notePatch(id, { alwaysOnTop: next === "top" });
    }, received);
  };
  // One slider for "how much paper": over an image it is the paper tint, otherwise the
  // paper's own opacity. Moving it also leaves "text only".
  const paper = note.bgTransparent ? 0 : activeBg ? activeBg.tint : backgroundOpacity(note);
  const setPaper = (value: number) => patch(activeBg ? { bgTint: value, bgTransparent: false } : { bgOpacity: value, bgTransparent: false });
  const position = activeBg ? BG_POSITIONS.reduce((best, entry) => (Math.abs(entry.pos - activeBg.pos) < Math.abs(best.pos - activeBg.pos) ? entry : best)) : BG_POSITIONS[1];
  const copy = () => run(async () => {
    const latest = await api.noteGet(id);
    const markdown = markdownForExport(latest.contentMd ?? "");
    await navigator.clipboard.writeText(latest.title ? `# ${latest.title}\n\n${markdown}` : markdown);
  }, () => setNotice(t("note.panel.copied")));
  const matchSize = () => run(() => api.noteMatchNeighborSize(id), (result) => {
    if (result === "matched") setNotice(t("note.panel.matched"));
    else setError(t(result === "noNeighbor" ? "note.matchSizeNoNeighbor" : "note.matchSizeNoRoom"));
  });
  const saveDefault = () => run(() => settingsApi.update({
    defaultNoteColor: note.color,
    defaultNoteTransparent: Boolean(note.bgTransparent),
    defaultNoteOpacity: Math.max(0, Math.min(100, note.bgOpacity ?? 100)),
    ...(activeBg
      ? { defaultNoteBg: { ...activeBg, hash: savedChoices.includes(activeBg.hash) ? activeBg.hash : (savedChoices[0] ?? activeBg.hash) }, defaultNoteBgChoices: savedChoices }
      : { clearDefaultNoteBg: true }),
  }), () => setNotice(t("note.panel.defaultSaved")));
  const pickBackground = (hash: string) => {
    if (!multi) return void patch({ background: hash });
    setChoices((previous) => previous.includes(hash) ? previous.filter((entry) => entry !== hash) : previous.length < MAX_CHOICES ? [...previous, hash] : previous);
  };
  const choicesChanged = JSON.stringify(choices) !== choicesKey;

  return (
    <div className={styles.panel} data-note-panel aria-busy={busy}>
      <header ref={headRef} className={styles.head}>
        <h1>{t("note.panel.title")}</h1>
        <button type="button" className={styles.iconButton} title={t("flyout.close")} aria-label={t("flyout.close")} onClick={close}>
          <Icon name="close" />
        </button>
      </header>

      <div className={styles.scroll}>
        <div ref={innerRef} className={styles.inner}>
          <section className={styles.section} aria-labelledby="np-look">
            <h2 id="np-look">{t("note.panel.look")}</h2>

            <fieldset className={styles.field} disabled={busy}>
              <legend>{t("note.panel.color")}</legend>
              <div className={styles.swatches}>
                {COLORS.map((entry) => (
                  <button key={entry.id} type="button" title={t(entry.name)} aria-label={t(entry.name)} aria-pressed={entry.id === color}
                    className={styles.swatch} style={swatchStyle(entry.id)} onClick={() => void patch({ color: entry.id })}>
                    {entry.id === color && <Icon name="check" />}
                  </button>
                ))}
                <button type="button" title={t("note.panel.customColor")} aria-label={t("note.panel.customColor")} aria-expanded={customOpen} aria-pressed={custom}
                  className={`${styles.swatch} ${custom ? "" : styles.swatchAdd}`} style={custom ? swatchStyle(color) : undefined}
                  onClick={() => setCustomOpen((open) => !open)}>
                  <Icon name={custom ? "check" : "plus"} />
                </button>
              </div>
              {customOpen && (
                <div className={styles.custom}>
                  <ColorPicker label={t("color.custom")} value={noteColorHex(color)} onCommit={(hex) => api.notePatch(id, { color: hex }).then(received)} />
                </div>
              )}
            </fieldset>

            <fieldset className={styles.field} disabled={busy}>
              <legend>{t("note.panel.background")}</legend>
              <div className={styles.thumbs}>
                <button type="button" className={`${styles.thumb} ${styles.thumbNone}`} aria-pressed={!activeBg} onClick={() => { setMulti(false); void patch({ background: "" }); }}>
                  {t("note.panel.bgNone")}
                </button>
                {gallery.map((hash, index) => {
                  const on = multi ? choices.includes(hash) : activeBg?.hash === hash;
                  return (
                    <button key={hash} type="button" className={styles.thumb} aria-label={t("note.bg.savedItem", { n: index + 1 })} aria-pressed={on}
                      disabled={multi && !on && choices.length >= MAX_CHOICES} onClick={() => pickBackground(hash)}>
                      <img src={blobUrl("thumb", hash)} alt="" draggable={false} />
                      {on && <span className={styles.thumbCheck} aria-hidden="true"><Icon name="check" /></span>}
                    </button>
                  );
                })}
                <button type="button" className={`${styles.thumb} ${styles.thumbAdd}`} title={t("note.bg.pickFile")} aria-label={t("note.bg.pickFile")}
                  onClick={() => void run(() => api.notePickBackground(id), received)}>
                  <Icon name="plus" />
                </button>
              </div>
              {multi && (
                <div className={styles.multi}>
                  <p className={styles.hint}>{t(choices.length >= MAX_CHOICES ? "note.bg.selectionLimit" : "note.bg.randomHint")}</p>
                  <button type="button" className={styles.button} disabled={!choicesChanged} onClick={() => void patch({ backgroundChoices: choices })}>
                    {choices.length ? t("note.bg.randomApply") : t("selection.applyClear")}
                  </button>
                </div>
              )}
            </fieldset>

            <div className={styles.field}>
              <BackgroundClarity
                label={t("note.panel.paper")}
                ends={[t("note.panel.paperLight"), t("note.panel.paperStrong")]}
                value={paper}
                disabled={busy}
                onCommit={setPaper}
              />
              <p className={styles.hint}>{t(activeBg ? "note.panel.paperHintImage" : "note.panel.paperHint")}</p>
            </div>

            <div className={styles.fold}>
              <button type="button" className={styles.foldButton} aria-expanded={more} aria-controls="np-more" onClick={() => setMore((open) => !open)}>
                <span>{t("note.panel.more")}</span>
                <Icon name="chevron" />
              </button>
              {more && (
                <fieldset id="np-more" className={styles.foldBody} disabled={busy}>
                  <Toggle label={t("note.panel.textOnly")} hint={t("note.panel.textOnlyHint")} checked={Boolean(note.bgTransparent)} onChange={(on) => void patch({ bgTransparent: on })} />
                  {activeBg && <>
                    <div className={styles.line}>
                      <span id="np-position">{t("note.panel.bgPosition")}</span>
                      <div className={styles.seg} role="group" aria-labelledby="np-position">
                        {BG_POSITIONS.map((entry) => (
                          <button key={entry.key} type="button" aria-pressed={entry === position} onClick={() => void patch({ bgPos: entry.pos })}>{t(entry.key)}</button>
                        ))}
                      </div>
                    </div>
                    <Toggle label={t("note.panel.bgBlur")} checked={activeBg.blur} onChange={(on) => void patch({ bgBlur: on })} />
                  </>}
                  {gallery.length > 1 && (
                    <Toggle label={t("note.panel.bgMulti")} checked={multi} onChange={(on) => { setMulti(on); if (!on) setChoices(savedChoices); }} />
                  )}
                  <Toggle label={t("note.panel.lock")} hint={t("note.bg.lockHint")} checked={Boolean(note.bgLocked)} onChange={(on) => void patch({ bgLocked: on })} />
                  <div className={styles.stack}>
                    <button type="button" className={styles.button} onClick={() => void run(() => api.noteBackgroundFromClipboard(id), received)}>{t("note.panel.bgFromClipboard")}</button>
                    <button type="button" className={styles.button} onClick={() => void saveDefault()}>{t("note.panel.saveDefault")}</button>
                    {activeBg && (
                      <button ref={applyAllRef} type="button" className={styles.button}
                        onClick={() => void run(() => settingsApi.notesCountActive(), (count) => setApplyAll({ background: activeBg, choices: savedChoices, count: Number(count) }))}>
                        {t("note.panel.applyBgAll")}
                      </button>
                    )}
                  </div>
                </fieldset>
              )}
            </div>
          </section>

          <section className={styles.section} aria-labelledby="np-place">
            <h2 id="np-place">{t("note.panel.place")}</h2>
            <div className={`${styles.seg} ${styles.segWide}`} role="group" aria-labelledby="np-place" aria-describedby="np-place-hint">
              {PLACES.map((entry) => (
                <button key={entry.id} type="button" aria-pressed={entry.id === place} disabled={busy} onClick={() => setPlace(entry.id)}>
                  <Icon name={entry.icon} />
                  <span>{t(entry.label)}</span>
                </button>
              ))}
            </div>
            <p id="np-place-hint" className={styles.hint}>{t(PLACES.find((entry) => entry.id === place)!.hint)}</p>
          </section>

          <section className={styles.section} aria-labelledby="np-actions">
            <h2 id="np-actions">{t("note.panel.actions")}</h2>
            <div className={styles.tiles}>
              <button type="button" disabled={busy} onClick={() => void run(() => api.noteCreate(id), close)}><Icon name="plus" /><span>{t("note.new")}</span></button>
              <button type="button" disabled={busy} title={t("note.panel.copyTip")} onClick={() => void copy()}><Icon name="copy" /><span>{t("note.panel.copy")}</span></button>
              <button type="button" disabled={busy} title={t("note.items.addTip")} onClick={() => void run(() => api.noteItemsPick(id, false))}><Icon name="file" /><span>{t("note.panel.addFile")}</span></button>
              <button type="button" disabled={busy} title={t("note.items.addTip")} onClick={() => void run(() => api.noteItemsPick(id, true))}><Icon name="folder" /><span>{t("note.panel.addFolder")}</span></button>
              <button type="button" disabled={busy} title={t("note.matchSizeTip")} onClick={() => void matchSize()}><Icon name="fit" /><span>{t("note.panel.matchSize")}</span></button>
              <button type="button" disabled={busy} title={t("note.hideTip")} onClick={() => void run(() => api.noteHide(id), close)}><Icon name="hide" /><span>{t("note.panel.hide")}</span></button>
              {/* Where hidden notes come back from; it leaves this note, so it says where it goes. */}
              <button type="button" className={styles.tileWide} disabled={busy} aria-labelledby="np-library" aria-describedby="np-library-hint"
                onClick={() => void run(() => api.openPanel("library"))}>
                <Icon name="list" />
                <span className={styles.tileText}>
                  <span id="np-library">{t("note.panel.library")}</span>
                  <small id="np-library-hint">{t("note.panel.libraryHint")}</small>
                </span>
                <Icon name="external" />
              </button>
            </div>
          </section>

          {error && <p className={styles.error} role="alert">{error}</p>}
          {notice && <p className={styles.notice} role="status">{notice}</p>}
        </div>
      </div>

      <footer ref={footRef} className={styles.foot}>
        {confirmDelete ? (
          <button type="button" className={`${styles.link} ${styles.danger}`} disabled={busy} onClick={() => void run(() => api.noteDelete(id), close)}>
            <TrashIcon /> {t("note.confirmDelete")}
          </button>
        ) : (
          <button type="button" className={`${styles.link} ${styles.danger}`} disabled={busy} onClick={() => setConfirmDelete(true)}>
            <TrashIcon /> {t("common.delete")}
          </button>
        )}
        <button type="button" className={styles.link} onClick={() => void api.openPanel("settings").catch((reason) => setError(errorText(reason)))}>
          {t("note.panel.appSettings")} <Icon name="external" />
        </button>
      </footer>

      {applyAll && (
        <ConfirmDialog
          title={t("note.panel.applyBgAll")}
          message={`${t("settings.applyExistingCount", { n: applyAll.count })}\n${t("note.panel.applyBgAllNew")}`}
          confirmLabel={t("settings.applyExistingConfirm")}
          busy={busy}
          // The dialog opened while its button was disabled, so the focus goes back by hand.
          onCancel={() => { applyAllRef.current?.focus(); setApplyAll(null); }}
          onConfirm={() => {
            const { background, choices } = applyAll;
            applyAllRef.current?.focus();
            setApplyAll(null);
            void run(() => settingsApi.applyBackgroundAll(background, choices), (count) => setNotice(t("settings.noteBgApplied", { n: Number(count) })));
          }}
        />
      )}
    </div>
  );
}
