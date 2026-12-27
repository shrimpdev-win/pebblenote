import { listen } from "@tauri-apps/api/event";
import { createContext, Fragment, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { LANGUAGES, t as translate, useT, type Key } from "../i18n";
import { api, blobUrl, settingsApi, type AppInfo, type AppRule, type AppSettings, type AppSettingsPatch, type AutostartStatus, type BackupInfo, type BackupStatus, type CaptureHealth, type Mode, type NoteColor, type ShortcutAction, type Skin, type Tag } from "../lib/api";
import { byteSize } from "../lib/format";
import { ColorPicker } from "../lib/ColorPicker";
import { contrastText, cssColorHex, normalizeHex, noteColorHex, notePaper } from "../lib/colors";
import { BG_POSITIONS } from "../note/Background";
import { BackgroundClarity } from "../note/BackgroundClarity";
import { ShortcutRecorder } from "./ShortcutRecorder";
import { acceleratorLabels } from "../lib/shortcutLabels";
import { StorageUsage } from "./StorageUsage";
import { ExcludedAppsBlock } from "./ExcludedAppsBlock";
import styles from "./Settings.module.css";
import { errorText } from "../lib/errors";
import { findExcludedApp, validateSourceExe } from "../lib/exclusions";
import { IconLabel } from "../lib/IconLabel";
import { shortcutConflict } from "../lib/shortcutConflicts";
import { currentVersion, UPDATE_ENDPOINT, UPDATE_PAGE_URL, type UpdateResult } from "../lib/update";
import { checkAndCache, clearSkipped, setAutoCheck, useUpdatePreferences } from "../lib/updateNotice";
import appIcon from "../assets/app-icon.png";

const NOTE_COLORS: { id: NoteColor; name: Key }[] = [
  { id: "yellow", name: "note.color.yellow" },
  { id: "blue", name: "note.color.blue" },
  { id: "pink", name: "note.color.pink" },
  { id: "green", name: "note.color.green" },
  { id: "purple", name: "note.color.purple" },
  { id: "gray", name: "note.color.gray" },
];

/** Line icons in the style of lib/NavIcon (PRD-0.2 D-16): emoji differ between Windows versions. */
const ICONS = {
  display: "M5 7V5h14v2M12 5v14M9 19h6",
  note: "M5 4h14v11l-5 5H5zM14 20v-5h5",
  clipboard: "M9 4h6v3H9zM7 5H5v16h14V5h-2M9 12h6M9 16h4",
  shortcuts: "M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10",
  data: "M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6",
  help: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01",
  search: "M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13ZM20 20l-4.6-4.6",
  check: "M5 12.5l4.5 4.5L19 7.5",
  chevron: "M9 6l6 6-6 6",
  close: "M6 6l12 12M18 6L6 18",
};
type IconKind = keyof typeof ICONS;

function Icon({ kind, size = 16 }: { kind: IconKind; size?: number }) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={styles.icon}>
      <path d={ICONS[kind]} />
    </svg>
  );
}

type Section = "general" | "background" | "clipboard" | "shortcuts" | "data" | "help";
const SECTION_KEY = "pn.settings.section";

/** A readable sentence for a capture skip/failure code; unknown codes are shown as they are. */
const CAPTURE_REASONS: Record<string, Key> = {
  capture_paused: "settings.reason.capture_paused",
  excluded_app: "settings.reason.excluded_app",
  privacy_marker: "settings.reason.privacy_marker",
  history_privacy_flag: "settings.reason.history_privacy_flag",
  image_capture_disabled: "settings.reason.image_capture_disabled",
  text_too_large: "settings.reason.text_too_large",
  image_too_large: "settings.reason.image_too_large",
  file_list_too_large: "settings.reason.file_list_too_large",
  queue_overloaded: "settings.reason.queue_overloaded",
  worker_panicked: "settings.reason.worker_panicked",
  clipboard_read_failed: "settings.reason.clipboard_read_failed",
  ingest_failed: "settings.reason.ingest_failed",
  no_supported_format: "settings.reason.no_supported_format",
  history_cleared: "settings.reason.history_cleared",
  source_unavailable: "settings.reason.source_unavailable",
  privacy_policy_unavailable: "settings.reason.privacy_policy_unavailable",
};
const captureReason = (code: string) => (CAPTURE_REASONS[code] ? translate(CAPTURE_REASONS[code]) : code);

type ApplyPart = "color" | "background" | "opacity" | "transparent";
const APPLY_PARTS: { id: ApplyPart; label: Key }[] = [
  { id: "color", label: "settings.applyPart.color" },
  { id: "background", label: "settings.applyPart.background" },
  { id: "opacity", label: "settings.applyPart.opacity" },
  { id: "transparent", label: "settings.applyPart.transparent" },
];

/** The ids are also sent by the tray and other windows; only the labels were renamed. */
const SECTIONS: { id: Section; label: Key; title: Key; icon: IconKind }[] = [
  { id: "general", label: "settings.nav.general", title: "settings.general", icon: "display" },
  { id: "background", label: "settings.nav.background", title: "settings.background", icon: "note" },
  { id: "clipboard", label: "settings.nav.clipboard", title: "settings.clipboard", icon: "clipboard" },
  { id: "shortcuts", label: "settings.nav.shortcuts", title: "settings.shortcuts", icon: "shortcuts" },
  { id: "data", label: "settings.nav.data", title: "settings.data", icon: "data" },
  { id: "help", label: "settings.nav.help", title: "help.title", icon: "help" },
];

type RowId =
  | "fontSize" | "mode" | "theme" | "language" | "autostart" | "mica" | "appIcon"
  | "noteColor" | "noteBg" | "notePaper" | "applyExisting" | "noteTitle" | "noteSnap" | "noteLibrary"
  | "bgStrength" | "bgPosition" | "bgBlur" | "noteTransparent"
  | "capture" | "retention" | "maxItems" | "captureImages" | "excludedApps"
  | "tabDisplay" | "clipboardColors" | "captureHealth" | "clearClips"
  | "shortcutFlyout" | "shortcutNewNote" | "shortcutToggleNotes"
  | "backup" | "restore" | "export" | "dataDir" | "storage" | "support"
  | "helpGlobal" | "helpFlyout" | "helpNotes" | "update" | "updateAuto" | "licenses";

/** Where every setting lives. Rarely needed rows fold away; irreversible ones stand apart. */
const LAYOUT: Record<Section, { groups: { caption?: Key; rows: RowId[] }[]; advanced?: RowId[]; danger?: RowId[] }> = {
  general: {
    groups: [{ rows: ["fontSize", "mode"] }, { rows: ["theme"] }, { rows: ["language", "autostart"] }],
    advanced: ["mica", "appIcon"],
  },
  background: {
    // Switches that act on every note at once come first: they are what people come here to flip.
    groups: [
      { caption: "settings.allNotes", rows: ["noteSnap", "noteTitle", "noteLibrary"] },
      { caption: "settings.newNoteLook", rows: ["noteColor", "noteBg", "notePaper"] },
      { rows: ["applyExisting"] },
    ],
    advanced: ["bgStrength", "bgPosition", "bgBlur", "noteTransparent"],
  },
  clipboard: {
    groups: [{ rows: ["capture"] }, { rows: ["retention", "maxItems", "captureImages"] }, { rows: ["excludedApps"] }],
    advanced: ["tabDisplay", "clipboardColors", "captureHealth"],
    danger: ["clearClips"],
  },
  shortcuts: { groups: [{ rows: ["shortcutFlyout", "shortcutNewNote", "shortcutToggleNotes"] }] },
  data: {
    groups: [{ rows: ["backup", "restore"] }, { rows: ["export", "dataDir"] }],
    advanced: ["storage", "support"],
  },
  help: { groups: [{ rows: ["helpGlobal"] }, { rows: ["helpFlyout"] }, { rows: ["helpNotes"] }, { rows: ["update", "updateAuto", "licenses"] }] },
};

/** Opening section requested by another window (e.g. the flyout's settings button). */
function takeRequestedSection(): Section | null {
  const s = localStorage.getItem(SECTION_KEY) as Section | null;
  localStorage.removeItem(SECTION_KEY);
  return s && SECTIONS.some((x) => x.id === s) ? s : null;
}

function Keys({ keys }: { keys: string }) {
  return (
    <span className={styles.keys}>
      {keys.split(" / ").map((k, i) => (
        // Each combo stays on one line; the list of combos wraps.
        <span key={i} className={styles.combo}>
          {i > 0 && <span className={styles.slash}>/</span>}
          {k.split("+").map((part, j) => (
            <kbd key={j}>{part}</kbd>
          ))}
        </span>
      ))}
    </span>
  );
}

const SHORTCUT_LABELS: Record<ShortcutAction, Key> = {
  flyout: "settings.shortcut.flyout",
  newNote: "settings.shortcut.newNote",
  toggleNotes: "settings.shortcut.toggleNotes",
};

/** Theme previews: tile background + accent, taken from design/0x-*.html. */
const SKINS: { id: Skin; label: Key; bg: string; fg: string }[] = [
  { id: "fluent", label: "theme.fluent", bg: "linear-gradient(135deg, #dfe8ff, #c8b6ff)", fg: "#2b6cff" },
  { id: "paper", label: "theme.paper", bg: "#c9a77c", fg: "#fdeb8b" },
  { id: "neon", label: "theme.neon", bg: "#0b0e14", fg: "#3df5a7" },
  { id: "aurora", label: "theme.aurora", bg: "linear-gradient(135deg, #ff7eb3, #7f5bff 55%, #22d3ee)", fg: "#ffffff" },
  { id: "pop", label: "theme.pop", bg: "#ffe14d", fg: "#111111" },
];

const RETENTION_DAYS = [1, 3, 7, 30, 90, 0];
const MAX_ITEMS_OPTIONS = [100, 500, 1000, 5000, 0];
const FONT_SIZES = [11, 12, 13, 14, 15, 16, 18, 20];
const TAG_COLORS = ["#2563eb", "#059669", "#d97706", "#7c3aed", "#e11d48", "#475569"] as const;
/** How long the "saved" line replaces the standing hint after a successful save. */
const SAVED_MS = 1500;
const RowLabel = createContext<string | undefined>(undefined);

function sameExeName(a: string, b: string): boolean {
  const ka = a.trim().toLowerCase();
  const kb = b.trim().toLowerCase();
  return ka.length > 0 && ka === kb;
}

/** Derives effective per-app rules from `appRules` while keeping legacy `excludedApps` reconciled. */
function deriveAppRules(settings: Pick<AppSettings, "excludedApps" | "appRules">): AppRule[] {
  const rules: AppRule[] = Array.isArray(settings.appRules)
    ? settings.appRules.map((rule) => ({
        exe: rule.exe,
        exclude: Boolean(rule.exclude),
        autoTagIds: Array.isArray(rule.autoTagIds) ? [...rule.autoTagIds] : [],
      }))
    : settings.excludedApps.map((exe) => ({ exe, exclude: true, autoTagIds: [] }));
  for (const exe of settings.excludedApps) {
    const existing = rules.find((rule) => rule.exe === exe || sameExeName(rule.exe, exe));
    if (existing) existing.exclude = true;
    else rules.push({ exe, exclude: true, autoTagIds: [] });
  }
  return rules;
}

function mergeStartup<T extends AutostartStatus>(current: AutostartStatus | null, incoming: T): T {
  if ((current?.autostartRevision ?? 0) <= (incoming.autostartRevision ?? 0)) return incoming;
  return { ...incoming, autostart: current!.autostart, autostartError: current!.autostartError,
    autostartBusy: current!.autostartBusy, autostartRevision: current!.autostartRevision };
}

const STARTUP_ERRORS: Record<string, Key> = {
  unavailable: "settings.autostartUnavailable", timeout: "settings.autostartTimeout",
  disabledByUser: "settings.autostartDisabledByUser", policy: "settings.autostartPolicy",
  changeFailed: "settings.autostartChangeFailed", saveFailed: "settings.autostartSaveFailed",
  rollbackFailed: "settings.autostartRollbackFailed", busy: "settings.autostartBusy",
};

function Toggle({ checked, disabled, onChange }: { checked: boolean; disabled?: boolean; onChange: (v: boolean) => void }) {
  const label = useContext(RowLabel);
  return (
    <span className={styles.toggleWrap}>
      {/* The state is also written out, so it does not depend on colour alone. */}
      <span className={styles.toggleText} aria-hidden="true">{translate(checked ? "settings.on" : "settings.off")}</span>
      <button
        type="button"
        role="switch"
        aria-labelledby={label}
        aria-checked={checked}
        disabled={disabled}
        className={`${styles.toggle} ${checked ? styles.toggleOn : ""}`}
        onClick={() => onChange(!checked)}
      >
        <span />
      </button>
    </span>
  );
}

/** A label on the left and its control on the right; `below` spans the full width underneath. */
function Row({ label, hint, tag, below, children }: { label: string; hint?: string; tag?: ReactNode; below?: ReactNode; children: ReactNode }) {
  const labelId = useId();
  return (
    <div className={styles.row}>
      <div className={styles.rowLabel} id={labelId}>
        <span>{label}{tag}</span>
        {hint && <small>{hint}</small>}
      </div>
      <div className={styles.rowControl}><RowLabel.Provider value={labelId}>{children}</RowLabel.Provider></div>
      {below}
    </div>
  );
}

/** A row whose control needs the full width: the label sits above it. */
function Block({ label, hint, tag, children }: { label: string; hint?: string; tag?: ReactNode; children: ReactNode }) {
  return (
    <div className={styles.block}>
      <div className={styles.rowLabel}>
        <span>{label}{tag}</span>
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </div>
  );
}

/** One card of related rows. A caption names the group for assistive technology too. */
function Group({ caption, children }: { caption?: string; children: ReactNode }) {
  const captionId = useId();
  return (
    <div className={styles.group} role={caption ? "group" : undefined} aria-labelledby={caption ? captionId : undefined}>
      {caption && <h3 className={styles.caption} id={captionId}>{caption}</h3>}
      {children}
    </div>
  );
}

interface RowSpec {
  /** Text the search box matches, in the current language. */
  words: (string | undefined)[];
  /** Not offered on this PC or in the current state (e.g. Mica outside the Fluent theme). */
  hidden?: boolean;
  render: (tag: ReactNode) => ReactNode;
}

export default function Settings() {
  const t = useT();
  const [section, setSection] = useState<Section>(() => takeRequestedSection() ?? "general");
  const [query, setQuery] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState<Partial<Record<Section, boolean>>>({});
  const main = useRef<HTMLElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLowerCase();
  useEffect(() => { main.current?.scrollTo({ top: 0 }); }, [section, needle]);
  const goTo = useCallback((next: Section) => { setQuery(""); setSection(next); }, []);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [tags, setTags] = useState<Tag[]>([]);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [shortcuts, setShortcuts] = useState<Record<ShortcutAction, string> | null>(null);
  const [activeShortcut, setActiveShortcut] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState<null | "unpinned" | "all">(null);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const [health, setHealth] = useState<CaptureHealth | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [backupStatus, setBackupStatus] = useState<BackupStatus | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const { auto, skipped } = useUpdatePreferences();
  const [updateSaveFailed, setUpdateSaveFailed] = useState(false);
  const [updateState, setUpdateState] = useState<"idle" | "checking" | UpdateResult>("idle");
  const [updateOpenError, setUpdateOpenError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const noticeTimer = useRef<number | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<number | undefined>(undefined);
  const markSaved = useCallback(() => {
    window.clearTimeout(savedTimer.current);
    setSaved(true);
    savedTimer.current = window.setTimeout(() => setSaved(false), SAVED_MS);
  }, []);
  const settingsGeneration = useRef(0);
  const mutationActive = useRef(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [startupPending, setStartupPending] = useState(false);
  const startupRequestActive = useRef(false);
  const startupSnapshot = useRef(settings);
  startupSnapshot.current = settings;
  const applyStartup = useCallback((status: AutostartStatus) => {
    setSettings((current) => current ? { ...current, ...mergeStartup(current, status) } : current);
  }, []);
  const startupWork = useCallback(async (enabled?: boolean) => {
    if (startupRequestActive.current) return;
    startupRequestActive.current = true;
    setStartupPending(true);
    const revision = startupSnapshot.current?.autostartRevision ?? 0;
    try {
      const status = await (enabled === undefined ? settingsApi.autostartRefresh() : settingsApi.autostartSet(enabled));
      applyStartup(status);
      if (enabled !== undefined && !status.autostartError && status.autostart === enabled) markSaved();
    } catch {
      // A transport failure belongs to this row; theme, notes and other settings stay usable.
      setSettings((current) => {
        if (!current || ((current.autostartRevision ?? 0) > revision && !current.autostartBusy)) return current;
        return { ...current, autostart: null, autostartError: "unavailable" };
      });
    } finally { startupRequestActive.current = false; setStartupPending(false); }
  }, [applyStartup, markSaved]);
  const startupReady = settings !== null;
  useEffect(() => {
    if (startupReady && section === "general") void startupWork();
  }, [startupReady, section, startupWork]);
  useEffect(() => {
    const off = listen<AutostartStatus>("autostart://changed", (event) => applyStartup(event.payload));
    return () => { void off.then((unlisten) => unlisten()); };
  }, [applyStartup]);

  const refreshHealth = useCallback(async () => {
    try { setHealth(await settingsApi.captureHealth()); setHealthError(null); }
    catch (e) { setHealthError(errorText(e)); }
  }, []);
  const refreshBackups = useCallback(async () => {
    try {
      const [status, list] = await Promise.all([settingsApi.backupStatus(), settingsApi.backups()]);
      setBackupStatus(status); setBackups(list); setBackupError(null);
    } catch (e) { setBackupError(errorText(e)); }
  }, []);

  useEffect(() => {
    let disposed = false;
    const initialGeneration = settingsGeneration.current;
    const failed = (e: unknown) => setNotice(errorText(e));
    settingsApi.appInfo().then(setInfo).catch(failed);
    void refreshHealth();
    void refreshBackups();
    const loadTags = () => {
      void api.tagsList().then((list) => {
        if (!disposed && Array.isArray(list)) setTags(list);
      }).catch(() => {});
    };
    loadTags();
    settingsApi.shortcuts().then((list) => setShortcuts(Object.fromEntries(list.map((s) => [s.action, s.accelerator])) as Record<ShortcutAction, string>)).catch(failed);
    const subs = [
      listen<AppSettings>("settings://changed", (e) => {
        settingsGeneration.current++;
        if (!disposed) setSettings((current) => mergeStartup(current, e.payload));
      }),
      listen("tags://changed", () => { if (!disposed) loadTags(); }),
      listen<{ paused: boolean }>("capture://paused", (e) => setInfo((i) => (i ? { ...i, capturePaused: e.payload.paused } : i))),
      listen<CaptureHealth>("capture://health", (e) => { setHealth(e.payload); setHealthError(null); }),
      // The tray asks an open settings window to show a tab (e.g. Help, PRD-0.2 C-04).
      listen<string>("settings://section", (e) => {
        if (SECTIONS.some((x) => x.id === e.payload)) goTo(e.payload as Section);
      }),
    ];
    void subs[0].then(() => settingsApi.getAll()).then((s) => {
      if (!disposed && settingsGeneration.current === initialGeneration) setSettings((current) => mergeStartup(current, s));
    }).catch(failed);
    // Already open: jump to the section another window asked for.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== SECTION_KEY || !e.newValue) return;
      const s = takeRequestedSection();
      if (s) goTo(s);
    };
    window.addEventListener("storage", onStorage);
    return () => {
      disposed = true;
      subs.forEach((p) => p.then((off) => off()));
      window.removeEventListener("storage", onStorage);
      window.clearTimeout(noticeTimer.current);
      window.clearTimeout(savedTimer.current);
    };
  }, [refreshHealth, refreshBackups, goTo]);

  const [applyChoice, setApplyChoice] = useState<{ parts: ApplyPart[]; count: number | null; busy: boolean } | null>(null);
  const applyTrigger = useRef<HTMLButtonElement>(null);
  const applyPanel = useRef<HTMLFieldSetElement>(null);
  const applyGeneration = useRef(0);
  const applyOwnsFocus = useRef(false);
  useEffect(() => {
    const inside = (target: EventTarget | null) => target instanceof Node
      && (target === applyTrigger.current || Boolean(applyPanel.current?.contains(target)));
    const focus = (event: FocusEvent) => {
      // Disabling/removing a control can leave body active without a new user destination.
      if (event.target !== document.body) applyOwnsFocus.current = inside(event.target);
    };
    const pointer = (event: PointerEvent) => { if (!inside(event.target)) applyOwnsFocus.current = false; };
    const blur = () => { applyOwnsFocus.current = false; };
    document.addEventListener("focusin", focus);
    document.addEventListener("pointerdown", pointer);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("focusin", focus);
      document.removeEventListener("pointerdown", pointer);
      window.removeEventListener("blur", blur);
    };
  }, []);
  const applyOpen = applyChoice !== null;
  const applyBusy = applyChoice?.busy ?? false;
  useEffect(() => {
    if (applyBusy || !applyOwnsFocus.current || document.activeElement !== document.body) return;
    if (applyOpen) applyPanel.current?.querySelector<HTMLInputElement>("input")?.focus();
    else applyTrigger.current?.focus();
  }, [applyOpen, applyBusy]);
  const closeApplyChoice = () => {
    applyGeneration.current++;
    setApplyChoice(null);
  };
  const perform = async (work: () => Promise<void>) => {
    if (mutationActive.current) return false;
    mutationActive.current = true;
    setSettingsBusy(true);
    try {
      await work();
      return true;
    } catch (e) {
      window.clearTimeout(noticeTimer.current);
      setNotice(errorText(e));
      return false;
    } finally { mutationActive.current = false; setSettingsBusy(false); }
  };
  const changeSettings = (work: () => Promise<AppSettings | null>) => perform(async () => {
    const generation = settingsGeneration.current;
    const result = await work();
    // A cancelled file dialog returns null: nothing was saved.
    if (result) markSaved();
    // A settings event may already contain a newer committed snapshot.
    if (result && generation === settingsGeneration.current) setSettings((current) => mergeStartup(current, result));
  });
  const onUpdatePreferenceSaved = (ok: boolean) => {
    setUpdateSaveFailed(!ok);
    if (ok) markSaved();
  };
  const update = (patch: AppSettingsPatch) => changeSettings(() => settingsApi.update(patch));
  const applyAppRules = (updatedRules: AppRule[], generation: number) => {
    if (generation === settingsGeneration.current) {
      const excluded = updatedRules.filter((rule) => rule.exclude).map((rule) => rule.exe);
      setSettings((current) => current ? { ...current, appRules: updatedRules, excludedApps: excluded } : current);
    }
  };
  const applyExcludedApps = (updated: string[], generation: number) => {
    if (generation === settingsGeneration.current) {
      setSettings((current) => {
        if (!current) return current;
        const nextRules: AppRule[] = [];
        for (const rule of deriveAppRules(current)) {
          const stillExcluded = updated.some((exe) => exe === rule.exe || sameExeName(exe, rule.exe));
          if (stillExcluded) nextRules.push({ ...rule, exclude: true });
          else if (rule.autoTagIds.length > 0) nextRules.push({ ...rule, exclude: false });
        }
        for (const exe of updated) {
          if (!nextRules.some((rule) => rule.exe === exe || sameExeName(rule.exe, exe))) {
            nextRules.push({ exe, exclude: true, autoTagIds: [] });
          }
        }
        return { ...current, excludedApps: updated, appRules: nextRules };
      });
    }
  };
  const commitExcludedApp = async (exe: string) => {
    const existing = findExcludedApp(startupSnapshot.current?.excludedApps ?? [], exe);
    const generation = settingsGeneration.current;
    const updated = await settingsApi.setAppExclusion(exe, true);
    applyExcludedApps(updated, generation);
    if (existing) {
      flash(t("settings.excludedAppsAlready", { app: existing }));
    } else {
      window.clearTimeout(noticeTimer.current);
      setNotice(null);
      markSaved();
    }
  };
  const addExcludedApp = (rawExe: string) => {
    const exe = validateSourceExe(rawExe);
    if (!exe) {
      flash(t("settings.excludedAppsInvalid"));
      return Promise.resolve(false);
    }
    return perform(() => commitExcludedApp(exe));
  };
  const upsertAppRule = (exe: string, exclude: boolean, autoTagIds: number[]) => perform(async () => {
    const generation = settingsGeneration.current;
    const updatedRules = await settingsApi.upsertAppRule(exe, exclude, autoTagIds);
    applyAppRules(updatedRules, generation);
    window.clearTimeout(noticeTimer.current);
    setNotice(null);
    markSaved();
  });
  const removeAppRule = (rule: AppRule) => perform(async () => {
    const generation = settingsGeneration.current;
    if (rule.autoTagIds.length === 0 && rule.exclude) {
      const updated = await settingsApi.setAppExclusion(rule.exe, false);
      applyExcludedApps(updated, generation);
    } else {
      const updatedRules = await settingsApi.removeAppRule(rule.exe);
      applyAppRules(updatedRules, generation);
    }
    window.clearTimeout(noticeTimer.current);
    setNotice(null);
    markSaved();
  });
  const createAppRuleTag = async (name: string): Promise<Tag | null> => {
    try {
      const color = TAG_COLORS[tags.length % TAG_COLORS.length];
      const created = await api.tagCreate(name, color);
      if (mountedRef.current) {
        setTags((current) => current.some((tag) => tag.id === created.id) ? current : [...current, created]);
      }
      return created;
    } catch (e) {
      window.clearTimeout(noticeTimer.current);
      setNotice(errorText(e));
      return null;
    }
  };
  const browseExcludedApp = () => perform(async () => {
    const picked = await settingsApi.pickExcludedApp();
    if (picked === null) return;
    const exe = validateSourceExe(picked);
    if (!exe) {
      flash(t("settings.excludedAppsInvalid"));
      return;
    }
    await commitExcludedApp(exe);
  });

  const flash = (msg: string) => {
    window.clearTimeout(noticeTimer.current);
    setNotice(msg);
    // Restart the timer so an older one cannot hide a newer message early.
    noticeTimer.current = window.setTimeout(() => setNotice(null), 5000);
  };

  if (!settings || !shortcuts || !info) return <div className={styles.loading} role={notice ? "alert" : "status"}>
    {notice || t("common.loading")}
    {notice && <button type="button" onClick={() => window.location.reload()}>{t("common.retry")}</button>}
  </div>;

  const systemLanguageName = LANGUAGES.find((l) => l.id === settings.systemLanguage)?.name ?? "English";
  const timeLabel = (ms: number | null) => ms === null ? t("settings.noHistory") : new Date(ms).toLocaleString(settings.resolvedLanguage);
  const backgroundChoices = settings.defaultNoteBgChoices?.length
    ? settings.defaultNoteBgChoices
    : (settings.defaultNoteBg ? [settings.defaultNoteBg.hash] : []);
  const defaultBg = backgroundChoices.length > 0
    ? {
        hash: settings.defaultNoteBg && backgroundChoices.includes(settings.defaultNoteBg.hash)
          ? settings.defaultNoteBg.hash
          : backgroundChoices[0],
        tint: settings.defaultNoteBg?.tint ?? 64,
        blur: settings.defaultNoteBg?.blur ?? false,
        pos: settings.defaultNoteBg?.pos ?? 50,
      }
    : null;
  const backgroundGallery = [...new Set([...(settings.noteBackgrounds ?? []), ...backgroundChoices])];
  const clipboardColors = settings.clipboardColors ?? {};
  const clipboardPaper = normalizeHex(clipboardColors.background ?? "") ?? cssColorHex("--panel-solid");
  const clipboardAutomaticInk = clipboardColors.background ? contrastText(clipboardPaper) : cssColorHex("--text", "#1B1B1F");
  const updateClipboardColor = (key: "background" | "text" | "accent", color: string | null) => {
    const next = { ...clipboardColors };
    if (color) next[key] = color;
    else delete next[key];
    return update({ clipboardColors: next });
  };
  const openApplyChoice = async () => {
    const generation = ++applyGeneration.current;
    applyOwnsFocus.current = document.activeElement === applyTrigger.current;
    setApplyChoice({ parts: [], count: null, busy: false });
    try {
      const count = await settingsApi.notesCountActive();
      if (generation !== applyGeneration.current) return;
      setApplyChoice((current) => current && { ...current, count });
    } catch (e) {
      if (generation !== applyGeneration.current) return;
      closeApplyChoice();
      flash(errorText(e));
    }
  };
  // One confirmed action replaces four buttons that overwrote every note without asking
  // (PRD-0.2 D-02/D-03).
  const applyToExisting = async () => {
    const choice = applyChoice;
    if (!choice?.parts.length) return;
    setApplyChoice({ ...choice, busy: true });
    let changed = 0;
    const done = await perform(async () => {
      for (const part of choice.parts) {
        if (part === "color") changed = Math.max(changed, await settingsApi.applyColorAll(settings.defaultNoteColor ?? "yellow"));
        if (part === "background") changed = Math.max(changed, await settingsApi.applyBackgroundAll(defaultBg, backgroundChoices));
        if (part === "opacity") changed = Math.max(changed, await settingsApi.applyOpacityAll(settings.defaultNoteTransparent ? 0 : (settings.defaultNoteOpacity ?? 100)));
        if (part === "transparent") changed = Math.max(changed, await settingsApi.applyTransparencyAll(Boolean(settings.defaultNoteTransparent)));
      }
    });
    if (done) {
      closeApplyChoice();
      flash(t("settings.applyExistingDone", { n: changed }));
    } else {
      setApplyChoice({ ...choice, busy: false });
    }
  };
  const toggleBackgroundChoice = (hash: string) => {
    if (!backgroundChoices.includes(hash) && backgroundChoices.length >= 64) return;
    const choices = backgroundChoices.includes(hash)
      ? backgroundChoices.filter((choice) => choice !== hash)
      : [...backgroundChoices, hash];
    if (choices.length === 0) {
      update({ clearDefaultNoteBg: true, defaultNoteBgChoices: [] });
      return;
    }
    update({
      defaultNoteBg: {
        hash: defaultBg && choices.includes(defaultBg.hash) ? defaultBg.hash : choices[0],
        tint: defaultBg?.tint ?? 64,
        blur: defaultBg?.blur ?? false,
        pos: defaultBg?.pos ?? 50,
      },
      defaultNoteBgChoices: choices,
    });
  };

  const appRules = deriveAppRules(settings);
  const workerStopped = Boolean(health && !info.capturePaused && !health.workerRunning);
  const captureState = info.capturePaused ? "paused" : workerStopped ? "stopped" : "on";
  const formatShortcutHelp = (accelerator: string) =>
    accelerator.trim() ? acceleratorLabels(accelerator).join("+") : "";
  const helpGroups: { id: RowId; title: string; rows: string[][]; note?: string }[] = [
    {
      id: "helpGlobal",
      title: t("help.global"),
      rows: [
        [formatShortcutHelp(shortcuts.flyout), t("help.f.open")],
        [formatShortcutHelp(shortcuts.newNote), t("settings.shortcut.newNote")],
        [formatShortcutHelp(shortcuts.toggleNotes), t("settings.shortcut.toggleNotes")],
      ],
    },
    {
      id: "helpFlyout",
      title: t("help.flyout"),
      rows: [
        ["↑ / ↓", t("help.f.move")],
        ["Enter", t("help.f.paste")],
        ["Shift+Enter", t("menu.pastePlain")],
        [`Ctrl+C / ${t("help.doubleClick")}`, t("help.f.copy")],
        ["Ctrl+P", t("help.f.pin")],
        ["Ctrl+M", t("help.f.toNote")],
        ["Ctrl+S", t("help.f.save")],
        ["Space", t("help.f.preview")],
        ["Del", t("help.f.delete")],
        ["Ctrl+Tab / Ctrl+Shift+Tab", t("help.f.tabs")],
        ["Tab / Shift+Tab", t("help.f.focus")],
        ["Shift+F10", t("help.f.menu")],
        ["Esc", t("help.f.close")],
        [t("help.rightClick"), t("help.f.menu")],
        [t("help.hover"), t("help.f.hover")],
      ],
      note: t("help.f.behavior"),
    },
    {
      id: "helpNotes",
      title: t("help.notes"),
      rows: [
        ["Ctrl+B / Ctrl+I / Ctrl+U", t("help.n.format")],
        ["Ctrl+Shift+X", t("help.n.strike")],
        ["Ctrl+Shift+7 / Ctrl+Shift+8 / Ctrl+Shift+9", t("help.n.lists")],
        ["Markdown", t("help.n.markdown")],
        [t("help.toolbar"), t("help.n.toolbar")],
        ["Ctrl+V", t("help.n.image")],
      ],
      note: t("help.n.bar"),
    },
  ];
  const helpRow = (group: (typeof helpGroups)[number]): RowSpec => ({
    words: [group.title, group.note, ...group.rows.flat().map((value) => value || t("settings.shortcutUnset"))],
    render: (tag) => (
      <Block label={group.title} tag={tag}>
        <dl className={styles.helpList}>
          {group.rows.map(([keys, desc]) => (
            <div key={keys + desc} className={styles.helpRow}>
              <dt>
                {!keys
                  ? <em>{t("settings.shortcutUnset")}</em>
                  : /^[A-Za-z↑]/.test(keys) && keys !== "Markdown"
                    ? <Keys keys={keys} />
                    : <em>{keys}</em>}
              </dt>
              <dd>{desc}</dd>
            </div>
          ))}
        </dl>
        {group.note && <small className={styles.muted}>{group.note}</small>}
      </Block>
    ),
  });
  const shortcutRow = (action: ShortcutAction): RowSpec => ({
    words: [
      t(SHORTCUT_LABELS[action]),
      shortcuts[action].trim() ? acceleratorLabels(shortcuts[action]).join("+") : t("settings.shortcutUnset"),
    ],
    render: () => (
      <ShortcutRecorder
        action={action}
        label={t(SHORTCUT_LABELS[action])}
        value={shortcuts[action]}
        activeRecorder={activeShortcut}
        onActiveChange={(owner, active) => setActiveShortcut((current) => active ? owner : current === owner ? null : current)}
        onBackgroundError={(err) => {
          window.clearTimeout(noticeTimer.current);
          setNotice((current) => current ? `${current}\n${String(err)}` : String(err));
        }}
        onChange={(v) => { setShortcuts((s) => (s ? { ...s, [action]: v } : s)); markSaved(); }}
      />
    ),
  });

  const rows: Record<RowId, RowSpec> = {
    fontSize: {
      words: [t("settings.fontSize"), t("settings.fontSizeHint"), t("settings.kw.fontSize")],
      render: (tag) => (
        <Row label={t("settings.fontSize")} hint={t("settings.fontSizeHint")} tag={tag}>
          <select aria-label={t("settings.fontSize")} value={settings.fontSize} onChange={(e) => update({ fontSize: Number(e.target.value) })}>
            {FONT_SIZES.map((v) => (
              <option key={v} value={v}>
                {v}px{v === 13 ? t("settings.fontSizeDefault") : ""}
              </option>
            ))}
          </select>
        </Row>
      ),
    },
    mode: {
      words: [t("settings.mode"), t("settings.modeHint"), t("settings.mode.light"), t("settings.mode.dark"), t("settings.kw.mode")],
      hidden: settings.theme !== "fluent",
      render: (tag) => (
        <Row label={t("settings.mode")} hint={t("settings.modeHint")} tag={tag}>
          <select aria-label={t("settings.mode")} value={settings.mode} onChange={(e) => update({ mode: e.target.value as Mode })}>
            <option value="system">{t("settings.mode.system")}</option>
            <option value="light">{t("settings.mode.light")}</option>
            <option value="dark">{t("settings.mode.dark")}</option>
          </select>
        </Row>
      ),
    },
    theme: {
      words: [t("settings.theme"), t("settings.themeHint"), ...SKINS.map((s) => t(s.label)), t("settings.kw.theme")],
      render: (tag) => (
        <Block label={t("settings.theme")} hint={t("settings.themeHint")} tag={tag}>
          <div className={styles.skins} role="group" aria-label={t("settings.theme")}>
            {SKINS.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={settings.theme === s.id}
                className={settings.theme === s.id ? styles.skinOn : ""}
                onClick={() => update({ theme: s.id })}
              >
                <span className={styles.skinTile} style={{ background: s.bg }}>
                  <span style={{ background: s.fg }} />
                </span>
                {t(s.label)}
              </button>
            ))}
          </div>
        </Block>
      ),
    },
    language: {
      words: [t("settings.language"), t("settings.languageHint"), "language", ...LANGUAGES.map((l) => l.name)],
      render: (tag) => (
        <Row label={t("settings.language")} hint={t("settings.languageHint")} tag={tag}>
          <select aria-label={t("settings.language")} value={settings.language} onChange={(e) => update({ language: e.target.value })}>
            <option value="system">{t("settings.languageSystem", { lang: systemLanguageName })}</option>
            {LANGUAGES.map((l) => (
              <option key={l.id} value={l.id}>{l.name}</option>
            ))}
          </select>
        </Row>
      ),
    },
    autostart: {
      words: [t("settings.autostart"), t("settings.autostartHint"), t("settings.kw.autostart")],
      render: (tag) => (
        <Row label={t("settings.autostart")} hint={t("settings.autostartHint")} tag={tag}>
          {settings.autostart === null
            ? <span role="status">{t("settings.autostartUnknown")}</span>
            : <Toggle checked={settings.autostart} disabled={startupPending || settings.autostartBusy} onChange={(v) => void startupWork(v)} />}
          <button type="button" disabled={startupPending} onClick={() => void startupWork()}>{t("settings.autostartCheck")}</button>
          {(startupPending || settings.autostartBusy) && !settings.autostartError && <span role="status">{t("settings.autostartBusy")}</span>}
          {settings.autostartError && <div className={styles.error} role="alert">{t(STARTUP_ERRORS[settings.autostartError] ?? "settings.autostartUnavailable")}</div>}
        </Row>
      ),
    },
    mica: {
      words: [t("settings.mica"), t("settings.micaHint")],
      hidden: !(settings.theme === "fluent" && settings.micaSupported),
      render: (tag) => (
        <Row label={t("settings.mica")} hint={t("settings.micaHint")} tag={tag}>
          <Toggle checked={settings.windowMica} onChange={(v) => update({ windowMica: v })} />
        </Row>
      ),
    },
    appIcon: {
      words: [t("settings.appIcon"), t("settings.appIconHint")],
      render: (tag) => (
        <Block label={t("settings.appIcon")} hint={t("settings.appIconHint")} tag={tag}>
          <div className={styles.iconRow}>
            <div className={styles.iconPreview}>
              {settings.customAppIcon ? (
                <img src={blobUrl("preview", settings.customAppIcon)} alt="" draggable={false} />
              ) : (
                <img src={appIcon} alt="" draggable={false} />
              )}
            </div>
            <div className={styles.rowControl}>
              <button type="button" onClick={() => changeSettings(settingsApi.pickAppIcon)}>
                {t("settings.appIconPick")}
              </button>
              <button type="button" onClick={() => changeSettings(settingsApi.appIconFromClipboard)}>
                {t("settings.appIconClipboard")}
              </button>
              {settings.customAppIcon && (
                <button type="button" onClick={() => update({ clearCustomAppIcon: true })}>
                  {t("settings.appIconReset")}
                </button>
              )}
            </div>
          </div>
        </Block>
      ),
    },

    noteColor: {
      words: [t("settings.noteColor"), t("settings.noteDefaultColor"), t("settings.noteDefaultColorHint"), ...NOTE_COLORS.map((c) => t(c.name))],
      render: (tag) => (
        <Block label={t("settings.noteColor")} hint={t("settings.noteDefaultColorHint")} tag={tag}>
          <div className={styles.noteSwatches} role="group" aria-label={t("settings.noteDefaultColor")}>
            {NOTE_COLORS.map((c) => {
              const active = (settings.defaultNoteColor ?? "yellow") === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  title={t(c.name)}
                  aria-label={t(c.name)}
                  aria-pressed={active}
                  className={active ? styles.noteSwatchOn : ""}
                  style={{ background: notePaper(c.id) }}
                  onClick={() => update({ defaultNoteColor: c.id })}
                />
              );
            })}
          </div>
          <details className={styles.more}>
            <summary>{t("settings.customColorMore")}</summary>
            <ColorPicker
              label={t("color.custom")}
              value={noteColorHex(settings.defaultNoteColor ?? "yellow")}
              disabled={settingsBusy}
              onCommit={(color) => update({ defaultNoteColor: color })}
            />
          </details>
        </Block>
      ),
    },
    noteBg: {
      words: [t("settings.noteBgTitle"), t("settings.noteBg"), t("settings.noteBgHint"), t("settings.noteBgSelectionHint")],
      render: (tag) => (
        <Block label={t("settings.noteBgTitle")} hint={t("settings.noteBgHint")} tag={tag}>
          <div className={styles.rowControl}>
            <button type="button" onClick={() => changeSettings(settingsApi.pickBackgrounds)}><IconLabel text={t("settings.noteBgAddFiles")} /></button>
            <button type="button" onClick={() => changeSettings(settingsApi.backgroundFromClipboard)}><IconLabel text={t("settings.noteBgAddClipboard")} /></button>
          </div>
          <div className={styles.bgSelection}>
            <p className={styles.desc}>{t("settings.noteBgSelectionHint")}</p>
            <span>{t("settings.noteBgSelectionCount", { n: backgroundChoices.length })}</span>
            <button type="button" disabled={settingsBusy || !backgroundChoices.length} onClick={() => update({ clearDefaultNoteBg: true, defaultNoteBgChoices: [] })}>{t("selection.clear")}</button>
          </div>
          {backgroundChoices.length >= 64 && <p className={styles.desc}>{t("note.bg.selectionLimit")}</p>}
          <div className={styles.bgGallery} role="group" aria-label={t("settings.noteBg")}>
            <button
              type="button"
              aria-pressed={backgroundChoices.length === 0}
              className={`${styles.bgCard} ${backgroundChoices.length === 0 ? styles.bgCardOn : ""}`}
              onClick={() => update({ clearDefaultNoteBg: true, defaultNoteBgChoices: [] })}
            >
              <span className={styles.bgNonePreview}>{t("settings.noteBgNone")}</span>
            </button>
            {backgroundGallery.map((hash, index) => {
              const active = backgroundChoices.includes(hash);
              return (
                <div key={hash} className={`${styles.bgCardWrap} ${active ? styles.bgCardOn : ""}`}>
                  <button
                    type="button"
                    aria-label={t("note.bg.savedItem", { n: index + 1 })}
                    aria-pressed={active}
                    disabled={!active && backgroundChoices.length >= 64}
                    className={styles.bgCardImgBtn}
                    onClick={() => toggleBackgroundChoice(hash)}
                  >
                    <img src={blobUrl("thumb", hash)} alt="" draggable={false} />
                    {active && <span className={styles.bgBadge}>✓ {t("settings.noteBgSelectedBadge")}</span>}
                  </button>
                  <button
                    type="button"
                    className={styles.bgRemoveBtn}
                    title={t("common.remove")}
                    aria-label={`${t("common.remove")}: ${t("note.bg.savedItem", { n: index + 1 })}`}
                    onClick={() => changeSettings(() => settingsApi.removeBackground(hash))}
                  >
                    ✕
                  </button>
                </div>
              );
            })}
          </div>
        </Block>
      ),
    },
    notePaper: {
      words: [t("settings.noteOpacity"), t("settings.noteOpacityHint"), t("settings.kw.noteOpacity")],
      render: (tag) => (
        <div className={styles.stack}>
          {/* The slider's own caption is the row title. */}
          <BackgroundClarity
            label={t("settings.noteOpacity")}
            value={settings.defaultNoteTransparent ? 0 : (settings.defaultNoteOpacity ?? 100)}
            disabled={settingsBusy}
            onCommit={(opacity) => update({ defaultNoteOpacity: opacity, defaultNoteTransparent: false })}
          />
          <small className={styles.muted}>{t("settings.noteOpacityHint")}{tag}</small>
        </div>
      ),
    },
    applyExisting: {
      words: [t("settings.applyExisting"), t("settings.applyExistingHint")],
      render: (tag) => (
        <Block label={t("settings.applyExisting")} hint={t("settings.applyExistingHint")} tag={tag}>
          {applyChoice ? (
            <fieldset ref={applyPanel} className={styles.applyPanel} disabled={applyChoice.busy}>
              <legend>{t("settings.applyExistingPick")}</legend>
              {APPLY_PARTS.map((part) => (
                <label key={part.id}>
                  <input
                    type="checkbox"
                    checked={applyChoice.parts.includes(part.id)}
                    onChange={(e) => setApplyChoice((current) => current && {
                      ...current,
                      parts: e.target.checked ? [...current.parts, part.id] : current.parts.filter((id) => id !== part.id),
                    })}
                  />
                  {t(part.label)}
                </label>
              ))}
              <p aria-live="polite">{applyChoice.count === null ? t("common.loading") : t("settings.applyExistingCount", { n: applyChoice.count })}</p>
              <div className={styles.rowControl}>
                <button type="button" className={styles.danger} disabled={!applyChoice.parts.length || !applyChoice.count} onClick={() => void applyToExisting()}>
                  {t("settings.applyExistingConfirm")}
                </button>
                <button type="button" onClick={closeApplyChoice}>{t("common.cancel")}</button>
              </div>
            </fieldset>
          ) : (
            <div className={styles.rowControl}>
              <button ref={applyTrigger} type="button" onClick={() => void openApplyChoice()}>{t("settings.applyExistingButton")}</button>
            </div>
          )}
        </Block>
      ),
    },
    noteTitle: {
      words: [t("settings.noteTitleAlwaysVisible"), t("settings.noteTitleAlwaysVisibleHint")],
      render: (tag) => (
        <Row label={t("settings.noteTitleAlwaysVisible")} hint={t("settings.noteTitleAlwaysVisibleHint")} tag={tag}>
          <Toggle checked={Boolean(settings.noteTitleAlwaysVisible)} onChange={(v) => update({ noteTitleAlwaysVisible: v })} />
        </Row>
      ),
    },
    noteSnap: {
      words: [t("settings.noteSnap"), t("settings.noteSnapHint"), t("settings.kw.noteSnap")],
      render: (tag) => (
        <Row label={t("settings.noteSnap")} hint={t("settings.noteSnapHint")} tag={tag}>
          {/* Settings saved before this switch existed have no value: snapping stays on. */}
          <Toggle checked={settings.noteSnap !== false} onChange={(v) => update({ noteSnap: v })} />
        </Row>
      ),
    },
    // Not a setting: people look here for the list of their notes, hidden ones included.
    noteLibrary: {
      words: [t("settings.noteLibrary"), t("settings.noteLibraryHint"), t("settings.kw.noteLibrary")],
      render: (tag) => (
        <Row label={t("settings.noteLibrary")} hint={t("settings.noteLibraryHint")} tag={tag}>
          <button type="button" onClick={() => perform(async () => { await settingsApi.openLibrary(); })}>{t("settings.noteLibraryOpen")}</button>
        </Row>
      ),
    },
    bgStrength: {
      words: [t("note.bg.strength"), t("note.bg.strengthHint"), t("settings.noteBgTitle")],
      render: (tag) => (
        <div className={styles.stack}>
          <BackgroundClarity
            label={t("note.bg.strength")}
            value={defaultBg ? 100 - defaultBg.tint : 0}
            disabled={settingsBusy || !defaultBg}
            onCommit={(clarity) => defaultBg
              ? update({ defaultNoteBg: { ...defaultBg, tint: 100 - clarity }, defaultNoteBgChoices: backgroundChoices })
              : Promise.resolve()}
          />
          <small className={styles.muted}>{t("note.bg.strengthHint")}{tag}</small>
        </div>
      ),
    },
    bgPosition: {
      words: [t("settings.noteBgPosition"), ...BG_POSITIONS.map((p) => t(p.key))],
      hidden: !defaultBg,
      render: (tag) => defaultBg && (
        <Row label={t("settings.noteBgPosition")} tag={tag}>
          <div className={styles.bgSeg} role="group" aria-label={t("note.bg.position")}>
            {BG_POSITIONS.map((p) => {
              const on = Math.abs(defaultBg.pos - p.pos) <= 20;
              return (
                <button
                  key={p.key}
                  type="button"
                  aria-pressed={on}
                  className={on ? styles.bgSegOn : ""}
                  onClick={() => update({ defaultNoteBg: { ...defaultBg, pos: p.pos }, defaultNoteBgChoices: backgroundChoices })}
                >
                  {t(p.key)}
                </button>
              );
            })}
          </div>
        </Row>
      ),
    },
    bgBlur: {
      words: [t("settings.noteBgBlur"), t("note.bg.blur")],
      hidden: !defaultBg,
      render: (tag) => defaultBg && (
        <Row label={t("settings.noteBgBlur")} tag={tag}>
          <Toggle
            checked={defaultBg.blur}
            onChange={(v) => update({ defaultNoteBg: { ...defaultBg, blur: v }, defaultNoteBgChoices: backgroundChoices })}
          />
        </Row>
      ),
    },
    noteTransparent: {
      words: [t("settings.noteTransparent"), t("settings.noteTransparentHint"), t("settings.kw.noteOpacity")],
      render: (tag) => (
        <Row label={t("settings.noteTransparent")} hint={t("settings.noteTransparentHint")} tag={tag}>
          <Toggle checked={Boolean(settings.defaultNoteTransparent)} onChange={(v) => update({ defaultNoteTransparent: v })} />
        </Row>
      ),
    },

    capture: {
      words: [t("settings.capture"), t("settings.capturePaused"), t("settings.captureOn"), t("settings.kw.capture")],
      render: (tag) => (
        <Row label={t("settings.capture")} hint={info.capturePaused ? t("settings.capturePaused") : t("settings.captureOn")} tag={tag}>
          <Toggle checked={!info.capturePaused} onChange={(v) => { void settingsApi.setPaused(!v).then(markSaved).catch((e) => flash(errorText(e))); }} />
        </Row>
      ),
    },
    retention: {
      words: [t("settings.retention"), t("settings.retentionHint")],
      render: (tag) => (
        <Row label={t("settings.retention")} hint={t("settings.retentionHint")} tag={tag}>
          <select aria-label={t("settings.retention")} value={settings.retentionDays} onChange={(e) => update({ retentionDays: Number(e.target.value) })}>
            {RETENTION_DAYS.map((d) => (
              <option key={d} value={d}>{d === 0 ? t("settings.unlimited") : t("settings.days", { n: d })}</option>
            ))}
          </select>
        </Row>
      ),
    },
    maxItems: {
      words: [t("settings.maxItems")],
      render: (tag) => (
        <Row label={t("settings.maxItems")} tag={tag}>
          <select aria-label={t("settings.maxItems")} value={settings.maxItems} onChange={(e) => update({ maxItems: Number(e.target.value) })}>
            {MAX_ITEMS_OPTIONS.map((n) => (
              <option key={n} value={n}>{n === 0 ? t("settings.unlimited") : t("settings.items", { n: n.toLocaleString() })}</option>
            ))}
          </select>
        </Row>
      ),
    },
    captureImages: {
      words: [t("settings.captureImages"), t("settings.captureImagesHint")],
      render: (tag) => (
        <Row label={t("settings.captureImages")} hint={t("settings.captureImagesHint")} tag={tag}>
          <Toggle checked={settings.captureImages} onChange={(v) => update({ captureImages: v })} />
        </Row>
      ),
    },
    excludedApps: {
      words: [
        t("settings.appRules"),
        t("settings.appRulesHint"),
        t("settings.excludedApps"),
        t("settings.excludedAppsHint"),
        t("settings.kw.excludedApps"),
        t("settings.appRulesExclude"),
        t("settings.appRulesAutoTags"),
        t("settings.appRulesAddTag"),
        t("settings.excludedAppsPickRunning"),
        t("settings.excludedAppsPickRecent"),
        t("settings.excludedAppsBrowse"),
        ...appRules.map((rule) => rule.exe),
      ],
      render: (tag) => (
        <Block label={t("settings.appRules")} hint={t("settings.appRulesHint")} tag={tag}>
          <ExcludedAppsBlock
            rules={appRules}
            tags={tags}
            settingsBusy={settingsBusy}
            onAdd={addExcludedApp}
            onUpsertRule={upsertAppRule}
            onRemove={removeAppRule}
            onCreateTag={createAppRuleTag}
            onBrowse={browseExcludedApp}
            onInvalidInput={() => flash(t("settings.excludedAppsInvalid"))}
          />
        </Block>
      ),
    },
    tabDisplay: {
      words: [t("settings.clipboardTabDisplay"), t("settings.clipboardTabDisplayHint")],
      render: (tag) => (
        <Row label={t("settings.clipboardTabDisplay")} hint={t("settings.clipboardTabDisplayHint")} tag={tag}>
          <select
            aria-label={t("settings.clipboardTabDisplay")}
            value={settings.clipboardTabDisplay ?? "text"}
            onChange={(e) => update({ clipboardTabDisplay: e.target.value as "text" | "icon" })}
          >
            <option value="text">{t("settings.clipboardTabText")}</option>
            <option value="icon">{t("settings.clipboardTabIcon")}</option>
          </select>
        </Row>
      ),
    },
    clipboardColors: {
      words: [t("settings.clipboardColors"), t("settings.clipboardColorsHint"), t("color.background"), t("color.text"), t("color.accent")],
      render: (tag) => (
        <Block label={t("settings.clipboardColors")} hint={t("settings.clipboardColorsHint")} tag={tag}>
          <div role="group" aria-label={t("settings.clipboardColors")}>
            <div className={styles.customColors}>
              <ColorPicker
                label={t("color.background")}
                value={clipboardPaper}
                disabled={settingsBusy}
                onCommit={(color) => updateClipboardColor("background", color)}
                onReset={clipboardColors.background ? () => updateClipboardColor("background", null) : undefined}
              />
              <ColorPicker
                label={t("color.text")}
                value={normalizeHex(clipboardColors.text ?? "") ?? clipboardAutomaticInk}
                disabled={settingsBusy}
                onCommit={(color) => updateClipboardColor("text", color)}
                onReset={clipboardColors.text ? () => updateClipboardColor("text", null) : undefined}
              />
              <ColorPicker
                label={t("color.accent")}
                value={normalizeHex(clipboardColors.accent ?? "") ?? (clipboardColors.background ? contrastText(clipboardPaper) : cssColorHex("--accent", "#2058D4"))}
                disabled={settingsBusy}
                onCommit={(color) => updateClipboardColor("accent", color)}
                onReset={clipboardColors.accent ? () => updateClipboardColor("accent", null) : undefined}
              />
            </div>
            {Object.values(clipboardColors).some(Boolean) && (
              <div className={styles.rowControl}>
                <button type="button" onClick={() => update({ clipboardColors: {} })}>{t("color.resetAll")}</button>
              </div>
            )}
          </div>
        </Block>
      ),
    },
    captureHealth: {
      words: [t("settings.captureHealth"), t("settings.captureHealthHint"), t("settings.captureSkipped"), t("settings.captureFailed")],
      render: (tag) => (
        <Block label={t("settings.captureHealth")} hint={t("settings.captureHealthHint")} tag={tag}>
          <div className={styles.healthBody}>
            {health && <>
              {/* While the section shows the stopped banner, that banner is the announcement. */}
              <p role={workerStopped && !needle ? undefined : "status"}>{info.capturePaused ? t("settings.capturePaused") : health.workerRunning ? t("settings.workerRunning") : t("settings.workerStopped")}</p>
              <dl className={styles.healthList}>
                <div><dt>{t("settings.captureQueue")}</dt><dd>{health.queuedItems} / {health.maxQueuedItems} · {byteSize(health.queuedBytes)} / {byteSize(health.maxQueuedBytes)}</dd></div>
                <div><dt>{t("settings.captureSkipped")}</dt><dd>{health.skippedCount.toLocaleString()}</dd></div>
                <div><dt>{t("settings.captureFailed")}</dt><dd>{health.failedCount.toLocaleString()}</dd></div>
                <div><dt>{t("settings.captureRestarts")}</dt><dd>{health.workerRestarts.toLocaleString()}</dd></div>
                <div><dt>{t("settings.lastSuccess")}</dt><dd>{timeLabel(health.lastSuccessAt)}</dd></div>
              </dl>
              {health.lastErrorCode && <small>{t("settings.lastIssue")}: {captureReason(health.lastErrorCode)}</small>}
            </>}
            {healthError && <p role="alert">{healthError}</p>}
            {!health && !healthError && <p role="status">{t("common.loading")}</p>}
            <button type="button" onClick={() => void refreshHealth()}>{t("common.refresh")}</button>
          </div>
        </Block>
      ),
    },
    clearClips: {
      words: [t("settings.clearClips"), t("settings.clearClipsHint"), t("settings.clearUnpinned"), t("settings.clearAll"), t("settings.kw.clearClips")],
      render: (tag) => (
        <Row label={t("settings.clearClips")} hint={t("settings.clearClipsHint")} tag={tag}>
          {confirmClear ? (
            <span className={styles.confirm}>
              {confirmClear === "all" ? t("settings.clearAllConfirm") : t("settings.clearUnpinnedConfirm")}
              <button
                type="button"
                className={styles.danger}
                onClick={() => perform(async () => {
                  const n = await settingsApi.clipsClear(confirmClear === "all");
                  setConfirmClear(null);
                  flash(t("settings.cleared", { n: n.toLocaleString() }));
                })}
              >
                {t("common.delete")}
              </button>
              <button type="button" onClick={() => setConfirmClear(null)}>{t("common.cancel")}</button>
            </span>
          ) : (
            <>
              <button type="button" className={styles.dangerOutline} onClick={() => setConfirmClear("unpinned")}>{t("settings.clearUnpinned")}</button>
              <button type="button" className={styles.dangerOutline} onClick={() => setConfirmClear("all")}>{t("settings.clearAll")}</button>
            </>
          )}
        </Row>
      ),
    },

    shortcutFlyout: shortcutRow("flyout"),
    shortcutNewNote: shortcutRow("newNote"),
    shortcutToggleNotes: shortcutRow("toggleNotes"),

    backup: {
      words: [t("settings.backup"), t("settings.backupHint"), t("settings.backupNow"), t("settings.backupStatus")],
      render: (tag) => (
        <Row
          label={t("settings.backup")}
          hint={t("settings.backupHint")}
          tag={tag}
          below={
            <div className={styles.rowBelow}>
              <div className={styles.subLabel}>{t("settings.backupStatus")}</div>
              {backupStatus && <dl className={styles.healthList}>
                <div><dt>{t("settings.lastSuccess")}</dt><dd>{timeLabel(backupStatus.lastSuccessMs)}{backupStatus.lastSuccessName && <small> · {backupStatus.lastSuccessName}</small>}</dd></div>
                <div><dt>{t("settings.lastFailure")}</dt><dd>{timeLabel(backupStatus.lastFailureMs)}</dd></div>
                {backupStatus.lastError && <div><dt>{t("settings.lastIssue")}</dt><dd role="alert">{backupStatus.lastError}</dd></div>}
              </dl>}
              {backupError && <p role="alert">{backupError}</p>}
              {!backupStatus && !backupError && <p role="status">{t("common.loading")}</p>}
              <button type="button" onClick={() => void refreshBackups()}>{t("common.refresh")}</button>
            </div>
          }
        >
          <button
            type="button"
            disabled={backingUp}
            onClick={async () => {
              setBackingUp(true);
              try { flash(t("settings.backedUp", { path: await settingsApi.backup() })); }
              catch (e) { flash(errorText(e)); }
              finally { setBackingUp(false); await refreshBackups(); }
            }}
          >
            {t("settings.backupNow")}
          </button>
        </Row>
      ),
    },
    restore: {
      words: [t("settings.restore"), t("settings.restoreHint"), t("settings.restoreFromFile")],
      render: (tag) => (
        <Block label={t("settings.restore")} hint={t("settings.restoreHint")} tag={tag}>
          <ul className={styles.backups}>
            {backups.length === 0 && <li className={styles.muted}>{t("settings.noBackups")}</li>}
            {backups.map((b) => (
              <li key={b.name}>
                <span>
                  {new Date(b.modifiedMs).toLocaleString(settings.resolvedLanguage)}
                  <small> · {(b.size / 1024).toFixed(0)} KB{b.name.includes("before-restore") ? t("settings.beforeRestore") : ""}</small>
                </span>
                {confirmRestore === b.name ? (
                  <span className={styles.confirm}>
                    {t("settings.restoreConfirm")}
                    <button type="button" className={styles.danger} onClick={() => settingsApi.restore(b.name).catch((e) => flash(errorText(e)))}>
                      {t("settings.restoreButton")}
                    </button>
                    <button type="button" onClick={() => setConfirmRestore(null)}>{t("common.cancel")}</button>
                  </span>
                ) : (
                  <button type="button" onClick={() => setConfirmRestore(b.name)}>{t("settings.restoreButton")}</button>
                )}
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => settingsApi.restore().catch((e) => flash(errorText(e)))}>
            {t("settings.restoreFromFile")}
          </button>
        </Block>
      ),
    },
    export: {
      words: [t("settings.export"), t("settings.exportHint"), t("settings.exportButton"), t("settings.importButton"), t("settings.kw.export")],
      render: (tag) => (
        <Row label={t("settings.export")} hint={t("settings.exportHint")} tag={tag}>
          <button
            type="button"
            onClick={async () => {
              try {
                const r = await settingsApi.exportZip();
                if (r) flash(t("settings.exported", { notes: r.notes, clips: r.clips, images: r.images }) + (r.missingImages ? t("settings.importedMissing", { n: r.missingImages }) : "") + (r.skippedNotes ? t("settings.exportSkipped", { n: r.skippedNotes }) : ""));
              } catch (e) {
                flash(errorText(e));
              }
            }}
          >
            {t("settings.exportButton")}
          </button>
          <button
            type="button"
            onClick={async () => {
              try {
                const r = await settingsApi.importZip();
                if (r) flash(t("settings.imported", { notes: r.notes, clips: r.clips }) + (r.missingImages ? t("settings.importedMissing", { n: r.missingImages }) : ""));
              } catch (e) {
                flash(errorText(e));
              }
            }}
          >
            {t("settings.importButton")}
          </button>
        </Row>
      ),
    },
    dataDir: {
      words: [t("settings.dataDir"), info.dataDir, t("settings.openFolder")],
      render: (tag) => (
        <Row label={t("settings.dataDir")} hint={info.dataDir} tag={tag}>
          <button type="button" onClick={() => perform(async () => { await settingsApi.openFolder(); })}>{t("settings.openFolder")}</button>
        </Row>
      ),
    },
    storage: {
      words: [t("settings.storage.title"), t("settings.storage.hint")],
      render: () => <div className={styles.stack}><StorageUsage /></div>,
    },
    support: {
      words: [t("settings.support"), t("settings.supportHint"), t("settings.openLogs"), t("settings.copyDiagnostics"), t("settings.kw.support")],
      render: (tag) => (
        // The explanation is long; side by side it would squeeze into a narrow column.
        <Block label={t("settings.support")} hint={t("settings.supportHint")} tag={tag}>
          <div className={styles.rowControl}>
            <button type="button" onClick={() => perform(async () => { await settingsApi.openLogs(); })}>{t("settings.openLogs")}</button>
            <button type="button" onClick={() => perform(async () => { await settingsApi.copyDiagnostics(); flash(t("settings.diagnosticsCopied")); })}>{t("settings.copyDiagnostics")}</button>
          </div>
        </Block>
      ),
    },

    helpGlobal: helpRow(helpGroups[0]),
    helpFlyout: helpRow(helpGroups[1]),
    helpNotes: helpRow(helpGroups[2]),
    update: {
      words: [
        t("settings.update"),
        t("settings.updateHint"),
        t("settings.updateCheck"),
        t("settings.kw.update"),
        currentVersion,
        UPDATE_ENDPOINT,
        UPDATE_PAGE_URL,
      ],
      render: (tag) => {
        const checking = updateState === "checking";
        const result = typeof updateState === "object" ? updateState : null;
        return (
          <Block label={t("settings.update")} hint={t("settings.updateHint")} tag={tag}>
            <div className={styles.updateBody}>
              <div className={styles.updateMeta}>{t("settings.updateCurrentVersion", { version: currentVersion })}</div>
              <div className={styles.rowControl}>
                <button
                  type="button"
                  disabled={checking}
                  onClick={async () => {
                    if (checking) return;
                    setUpdateOpenError(null);
                    setUpdateState("checking");
                    const next = await checkAndCache();
                    if (mountedRef.current) setUpdateState(next);
                  }}
                >
                  {checking ? t("settings.updateChecking") : t("settings.updateCheck")}
                </button>
                {result?.state === "available" && (
                  <button
                    type="button"
                    className={styles.updatePrimary}
                    onClick={async () => {
                      setUpdateOpenError(null);
                      try {
                        await settingsApi.openUpdatePage();
                      } catch (e) {
                        if (mountedRef.current) setUpdateOpenError(errorText(e));
                      }
                    }}
                  >
                    {t("settings.updateOpenPage")}
                  </button>
                )}
              </div>
              {checking && <p className={styles.updateStatus} role="status">{t("settings.updateChecking")}</p>}
              {result?.state === "current" && (
                <p className={styles.updateStatus} role="status">{t("settings.updateUpToDate", { version: currentVersion })}</p>
              )}
              {result?.state === "available" && (
                <p className={styles.updateStatus} role="status">{t("settings.updateAvailable", { version: result.version })}</p>
              )}
              {result?.state === "failed" && (
                <p className={styles.error} role="alert">{t("settings.updateFailed")}</p>
              )}
              {updateOpenError && <p className={styles.error} role="alert">{updateOpenError}</p>}
            </div>
          </Block>
        );
      },
    },
    updateAuto: {
      words: [
        t("settings.updateAuto"),
        t("settings.updateAutoHint"),
        skipped ? t("settings.updateRestore", { version: skipped }) : undefined,
      ],
      render: (tag) => (
        <Row
          label={t("settings.updateAuto")}
          hint={t("settings.updateAutoHint")}
          tag={tag}
          below={updateSaveFailed && <p className={styles.error} role="alert">{t("update.saveFailed")}</p>}
        >
          <Toggle checked={auto} onChange={(enabled) => onUpdatePreferenceSaved(setAutoCheck(enabled))} />
          {skipped && (
            <button type="button" onClick={() => onUpdatePreferenceSaved(clearSkipped())}>
              {t("settings.updateRestore", { version: skipped })}
            </button>
          )}
        </Row>
      ),
    },
    licenses: {
      words: [t("settings.licenses"), t("settings.licensesHint", { version: info.version }), t("settings.licensesOpen")],
      render: (tag) => (
        <Row label={t("settings.licenses")} hint={t("settings.licensesHint", { version: info.version })} tag={tag}>
          <button type="button" onClick={() => perform(async () => { await settingsApi.openLicenses(); })}>{t("settings.licensesOpen")}</button>
        </Row>
      ),
    },
  };

  const shown = (ids: RowId[] = []) => ids.filter((id) => !rows[id].hidden);
  const card = (ids: RowId[], tagged?: Set<RowId>, danger = false) => (
    <div className={`${styles.card} ${danger ? styles.cardDanger : ""}`}>
      {ids.map((id) => (
        <Fragment key={id}>
          {rows[id].render(tagged?.has(id) ? <span className={styles.tag} aria-hidden="true">{t("settings.advancedTag")}</span> : null)}
        </Fragment>
      ))}
    </div>
  );

  const sectionView = () => {
    const layout = LAYOUT[section];
    const advanced = shown(layout.advanced);
    const danger = shown(layout.danger);
    return (
      <>
        <h2>{t(SECTIONS.find((s) => s.id === section)!.title)}</h2>
        {section === "shortcuts" && <p className={styles.desc}>{t("settings.shortcutsDesc")}</p>}
        {section === "help" && <p className={styles.desc}>{t("help.intro")}</p>}
        {/* Diagnostics are folded, but a stopped capture worker is shown right away. */}
        {section === "clipboard" && workerStopped && (
          <p className={`${styles.error} ${styles.banner}`} role="status">{t("settings.workerStopped")}</p>
        )}
        {layout.groups.map((group) => {
          const ids = shown(group.rows);
          return ids.length > 0 && (
            <Group key={group.rows[0]} caption={group.caption && t(group.caption)}>{card(ids)}</Group>
          );
        })}
        {section === "shortcuts" && (Object.keys(SHORTCUT_LABELS) as ShortcutAction[]).map((action) => {
          const conflict = shortcutConflict(shortcuts[action]);
          return conflict && (
            <p key={action} className={styles.conflict} role="note">
              ⚠ {acceleratorLabels(shortcuts[action]).join("+")} · {t(SHORTCUT_LABELS[action])}: {t(conflict)}
            </p>
          );
        })}
        {advanced.length > 0 && (
          <details
            className={styles.advanced}
            open={Boolean(advancedOpen[section])}
            onToggle={(e) => {
              const open = e.currentTarget.open;
              setAdvancedOpen((current) => (Boolean(current[section]) === open ? current : { ...current, [section]: open }));
            }}
          >
            <summary><Icon kind="chevron" size={14} />{t("settings.advanced", { n: advanced.length })}</summary>
            {/* Mounted on demand: the storage row measures the disk as soon as it exists. */}
            {advancedOpen[section] && card(advanced)}
          </details>
        )}
        {danger.length > 0 && (
          <Group caption={t("settings.dangerZone")}>{card(danger, undefined, true)}</Group>
        )}
        {section === "data" && <p className={styles.desc}>{t("settings.privacy")}</p>}
      </>
    );
  };

  const searchView = () => {
    const found = SECTIONS.map((s) => {
      const layout = LAYOUT[s.id];
      const folded = new Set(layout.advanced ?? []);
      const ids = shown([...layout.groups.flatMap((group) => group.rows), ...(layout.advanced ?? []), ...(layout.danger ?? [])])
        .filter((id) => [t(s.label), ...rows[id].words].some((word) => word?.toLowerCase().includes(needle)));
      return { section: s, ids, folded };
    }).filter((entry) => entry.ids.length > 0);
    const count = found.reduce((sum, entry) => sum + entry.ids.length, 0);
    if (count === 0) return (
      <div className={styles.empty}>
        <Icon kind="search" size={24} />
        <h2>{t("settings.searchEmpty", { q: query.trim() })}</h2>
        <p>{t("settings.searchEmptyHint")}</p>
      </div>
    );
    return (
      <>
        <h2 className={styles.found}>{t("settings.searchResults", { q: query.trim(), n: count })}</h2>
        {found.map(({ section: s, ids, folded }) => (
          <Group key={s.id} caption={t(s.label)}>{card(ids, folded)}</Group>
        ))}
      </>
    );
  };

  return (
    <div className={styles.root}>
      <aside className={styles.side}>
        <div className={styles.sideHead}>
          <span className={styles.brand}>{t("app.name")}</span>
          <button
            type="button"
            className={`${styles.pill} ${captureState === "paused" ? styles.pillPaused : captureState === "stopped" ? styles.pillStopped : ""}`}
            title={t("settings.pill.title")}
            onClick={() => goTo("clipboard")}
          >
            <span aria-hidden="true">{captureState === "on" ? "●" : captureState === "paused" ? "‖" : "!"}</span>
            {t(captureState === "on" ? "settings.pill.on" : captureState === "paused" ? "settings.pill.paused" : "settings.pill.stopped")}
          </button>
        </div>
        <div className={styles.search} onClick={(e) => { if (e.target === e.currentTarget) searchInput.current?.focus(); }}>
          <Icon kind="search" size={15} />
          <input
            ref={searchInput}
            type="search"
            value={query}
            placeholder={t("settings.search")}
            aria-label={t("settings.search")}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query && !e.nativeEvent.isComposing) { e.preventDefault(); setQuery(""); }
            }}
          />
          {query && (
            <button
              type="button"
              className={styles.searchClear}
              title={t("settings.searchClear")}
              aria-label={t("settings.searchClear")}
              onClick={() => { setQuery(""); searchInput.current?.focus(); }}
            >
              <Icon kind="close" size={13} />
            </button>
          )}
        </div>
        <nav className={styles.nav} aria-label={t("settings.navLabel")}>
          {SECTIONS.map((s) => {
            const current = !needle && section === s.id;
            return (
              <button key={s.id} type="button" aria-current={current ? "page" : undefined} className={current ? styles.navOn : ""} onClick={() => goTo(s.id)}>
                <Icon kind={s.icon} />{t(s.label)}
              </button>
            );
          })}
        </nav>
        <div className={styles.foot}>
          {!saved && <span className={styles.footHint}>{t("settings.saveHint")}</span>}
          {/* The standing hint is not announced again after every save; only "saved" is. */}
          <span className={styles.footSaved} aria-live="polite">
            {saved && <><Icon kind="check" size={13} />{t("settings.saved")}</>}
          </span>
          <span className={styles.version}>v{info.version}</span>
        </div>
      </aside>

      <main ref={main} className={styles.main} aria-busy={settingsBusy}>
        <fieldset disabled={settingsBusy} className={styles.fields}>
          {needle ? searchView() : sectionView()}
        </fieldset>
        {notice && <div className={styles.notice} role="status">{notice}</div>}
      </main>
    </div>
  );
}
