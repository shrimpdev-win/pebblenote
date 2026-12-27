import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { NoteDraft } from "../note/save-session";
import { createSettingsReader } from "./settingsReader.ts";

const settingsReader = createSettingsReader<AppSettings>(
  () => invoke<AppSettings>("settings_get_all"),
  (changed) => listen("settings://changed", changed),
);

export interface NativeNoteDraft {
  draft: NoteDraft;
  session: string;
  revision: number;
  fingerprint: string;
}

export interface NoteRecovery {
  checkpoint: NativeNoteDraft | null;
  /** Only local drafts newer than the acknowledged native commit are eligible.
   * null prevents replay across restore/purge/another note identity. */
  localAfter: number | null;
}

export type ClipKind = "text" | "link" | "email" | "color" | "code" | "image" | "files";
export type Tab = "all" | "text" | "image" | "link";

export interface Clip {
  id: number;
  kind: ClipKind;
  preview: string | null;
  blobHash: string | null;
  width: number | null;
  height: number | null;
  isCapture: boolean;
  originUrl: string | null;
  sourceExe: string | null;
  sourceTitle: string | null;
  pinned: boolean;
  copyCount: number;
  useCount: number;
  byteSize: number;
  createdAt: number;
  lastUsedAt: number;
  /** HTML formatting is stored, so "paste as plain text" differs from a normal paste. */
  hasHtml: boolean;
  /** Tag IDs assigned to this clip in tag display order. */
  tagIds?: number[];
}

export interface Tag {
  id: number;
  name: string;
  color: string;
  sortOrder: number;
  clipCount: number;
}

export interface TagFilter {
  tagIds: number[];
  untaggedOnly: boolean;
}

export interface BulkPanelState {
  active: boolean;
  count: number;
  available: number;
  busy: boolean;
  selectedIds: number[];
}

export interface AppRule {
  exe: string;
  exclude: boolean;
  autoTagIds: number[];
}

export interface ClipDetail {
  clip: Clip;
  fullText: string | null;
  ocrText: string | null;
}

export interface ClipStats {
  total: number;
  retentionDays: number;
  capturePaused: boolean;
}

export type NoteColor = "yellow" | "blue" | "pink" | "green" | "purple" | "gray" | `#${string}`;

export interface NoteBackground {
  hash: string;
  tint: number;
  blur: boolean;
  pos: number;
}

/** A file, folder or shortcut registered on a note as a launchable icon. */
export interface NoteItem {
  id: number;
  path: string;
  label: string;
  /** The target no longer exists (moved, deleted, unplugged drive). */
  missing: boolean;
}

export interface Note {
  id: number;
  title: string;
  doc: string;
  contentText: string;
  contentMd: string;
  images: string[];
  color: NoteColor;
  alwaysOnTop: boolean;
  visible: boolean;
  /** Pinned to the desktop: the window stays behind other windows until the desktop is in front. */
  desk?: boolean;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  /** Background image blob hash, or null. */
  bgHash: string | null;
  /** Saved candidates; the selected bgHash stays unchanged until explicitly reapplied. */
  bgChoices?: string[];
  /** Note-colour tint over the background image, in percent. */
  bgTint: number;
  bgBlur: boolean;
  /** Vertical focus of the cover-cropped background, 0 (top) – 100 (bottom). */
  bgPos: number;
  bgTransparent?: boolean;
  /** Paper colour opacity, 0–100. Images, text and controls remain unchanged. */
  bgOpacity?: number;
  /** Kept as is when colour, background or opacity is applied to all existing notes. */
  bgLocked?: boolean;
  /** Edit lock: the note shows only its title and text until it is double-clicked. */
  editLocked?: boolean;
}

export interface NotePatch {
  title?: string;
  color?: NoteColor;
  alwaysOnTop?: boolean;
  /** Blob hash to use as background; "" removes it. */
  background?: string;
  /** Randomly select and save one candidate; an empty list removes the background. */
  backgroundChoices?: string[];
  bgTint?: number;
  bgBlur?: boolean;
  bgPos?: number;
  bgTransparent?: boolean;
  bgOpacity?: number;
  bgLocked?: boolean;
  editLocked?: boolean;
}

export const PAGE_SIZE = 50;

export interface Page<T> {
  items: T[];
  nextOffset: number | null;
}

/** Library projection: bounded preview and thumbnails, never full editor JSON/Markdown. */
export type NoteSummary = Omit<Note, "doc" | "contentMd"> & { imageCount: number };

export const api = {
  clipsList: (query: string, tab: Tab, offset: number, limit = PAGE_SIZE, pinnedOnly = false, tagFilter?: TagFilter) => {
    const payload: Record<string, unknown> = { query, tab, offset, limit, pinnedOnly };
    if (tagFilter?.untaggedOnly) payload.untaggedOnly = true;
    else if (tagFilter?.tagIds.length) payload.tagIds = tagFilter.tagIds;
    return invoke<Clip[]>("clips_list", { query: payload });
  },
  clipsPage: async (query: string, tab: Tab, offset: number, requested = PAGE_SIZE, pinnedOnly = false, tagFilter?: TagFilter): Promise<Page<Clip>> => {
    // The server caps lists at 1,000. Reserve one row for an explicit continuation probe.
    const limit = Math.max(1, Math.min(999, requested));
    const payload: Record<string, unknown> = { query, tab, offset, limit: limit + 1, pinnedOnly };
    if (tagFilter?.untaggedOnly) payload.untaggedOnly = true;
    else if (tagFilter?.tagIds.length) payload.tagIds = tagFilter.tagIds;
    const rows = await invoke<Clip[]>("clips_list", { query: payload });
    return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
  },
  clipsStats: () => invoke<ClipStats>("clips_stats"),
  clipDetail: (id: number) => invoke<ClipDetail>("clip_detail", { id }),
  tagsList: () => invoke<Tag[]>("tags_list"),
  tagCreate: (name: string, color?: string) => invoke<Tag>("tag_create", { name, color: color ?? null }),
  tagUpdate: (id: number, patch: { name?: string; color?: string }) =>
    invoke<Tag>("tag_update", { id, name: patch.name ?? null, color: patch.color ?? null }),
  tagDelete: (id: number) => invoke<boolean>("tag_delete", { id }),
  clipTagToggle: (clipId: number, tagId: number, assigned: boolean) =>
    invoke<Clip | null>("clip_tag_toggle", { clipId, tagId, assigned }),
  clipsTagMany: (clipIds: number[], tagId: number, assigned: boolean) =>
    invoke<number>("clips_tag_many", { clipIds, tagId, assigned }),
  tagPanelToggle: (open?: boolean) => invoke<boolean>("tag_panel_toggle", { open: open ?? null }),
  tagPanelFit: (width: number, height: number) => invoke<void>("tag_panel_fit", { width, height }),
  tagPanelClose: () => invoke<void>("tag_panel_close"),
  tagPanelGetFilter: () => invoke<TagFilter>("tag_panel_get_filter"),
  tagPanelSetFilter: (filter: TagFilter) => invoke<TagFilter>("tag_panel_set_filter", { filter }),
  bulkPanelSync: (bulk: BulkPanelState) => invoke<boolean>("bulk_panel_sync", { bulk }),
  bulkPanelGetState: () => invoke<BulkPanelState>("bulk_panel_get_state"),
  bulkPanelFit: (width: number, height: number) => invoke<void>("bulk_panel_fit", { width, height }),
  bulkPanelAction: (
    action: string,
    extra?: { tagId?: number; assigned?: boolean; tagName?: string },
  ) =>
    invoke<void>("bulk_panel_action", {
      action,
      tagId: extra?.tagId ?? null,
      assigned: extra?.assigned ?? null,
      tagName: extra?.tagName ?? null,
    }),
  clipCopy: (id: number) => invoke<void>("clip_copy", { id }),
  clipCopyPath: (id: number) => invoke<void>("clip_copy_path", { id }),
  clipCopyImageText: (id: number) => invoke<void>("clip_copy_image_text", { id }),
  clipPaste: (id: number) => invoke<boolean>("clip_paste", { id }),
  clipPin: (id: number, pinned: boolean) => invoke<Clip | null>("clip_pin", { id, pinned }),
  clipsPinMany: (ids: number[], pinned: boolean) => invoke<void>("clips_pin_many", { ids, pinned }),
  clipDelete: (ids: number[]) => invoke<number>("clip_delete", { ids }),
  flyoutHide: () => invoke<void>("flyout_hide"),
  clipPastePlain: (id: number) => invoke<boolean>("clip_paste_plain", { id }),
  /** Creates a sticky at the cursor if it is outside the flyout; null when dropped inside. */
  clipDropToDesktop: (id: number) => invoke<Note | null>("clip_drop_to_desktop", { id }),
  flyoutPinned: () => invoke<boolean>("flyout_pinned"),
  flyoutSetPinned: (pinned: boolean) => invoke<boolean>("flyout_set_pinned", { pinned }),
  flyoutResetPosition: () => invoke<void>("flyout_reset_position"),
  clipToNote: (id: number) => invoke<Note>("clip_to_note", { id }),
  openPanel: (panel: "library" | "settings") => invoke<void>("open_panel", { panel }),
  clipSaveFile: (id: number) => invoke<string | null>("clip_save_file", { id }),
  clipsSaveZip: (ids: number[]) => invoke<string | null>("clips_save_zip", { ids }),
  clipPasteAsFile: (id: number) => invoke<boolean>("clip_paste_as_file", { id }),
  clipOpenLink: (id: number) => invoke<void>("clip_open_link", { id }),

  noteGet: (id: number) => invoke<Note>("note_get", { id }),
  noteDraftGet: (id: number, session: string) => invoke<NoteRecovery>("note_draft_get", { id, session }),
  noteDraftPut: (id: number, session: string, revision: number, draft: NoteDraft) =>
    invoke<{ fingerprint: string }>("note_draft_put", { id, session, revision, draft }),
  noteCreate: (nearId?: number) => invoke<Note>("note_create", { nearId }),
  noteUpdateContent: (id: number, doc: string, contentText: string, contentMd: string, blobHashes: string[]) =>
    invoke<void>("note_update_content", { id, doc, contentText, contentMd, blobHashes }),
  notePatch: (id: number, patch: NotePatch) => patch.background !== undefined || patch.backgroundChoices !== undefined
    ? settingsReader.change(() => invoke<Note>("note_patch", { id, patch }))
    : invoke<Note>("note_patch", { id, patch }),
  /** Native image picker; resolves null if cancelled. */
  notePickBackground: (id: number) => settingsReader.change(() => invoke<Note | null>("note_pick_background", { id })),
  noteBackgroundFromClipboard: (id: number) => settingsReader.change(() => invoke<Note>("note_background_from_clipboard", { id })),
  noteHide: (id: number) => invoke<void>("note_hide", { id }),
  /** Saves the note, then shows it behind the desktop icons instead of as a window. */
  noteDeskAttach: (id: number) => invoke<void>("note_desk_attach", { id }),
  /** Makes a desktop-pinned note an ordinary window again. */
  noteDeskDetach: (id: number) => invoke<void>("note_desk_detach", { id }),
  noteItemsList: (id: number) => invoke<NoteItem[]>("note_items_list", { id }),
  /** Registers files (or folders) picked in the system dialog; resolves to the note's items. */
  noteItemsPick: (id: number, folders: boolean) => invoke<NoteItem[]>("note_items_pick", { id, folders }),
  noteItemOpen: (itemId: number) => invoke<void>("note_item_open", { itemId }),
  noteItemReveal: (itemId: number) => invoke<void>("note_item_reveal", { itemId }),
  noteItemRemove: (itemId: number) => invoke<void>("note_item_remove", { itemId }),
  noteItemMove: (itemId: number, index: number) => invoke<void>("note_item_move", { itemId, index }),
  /** PNG bytes of the target's Explorer icon. */
  noteItemIcon: (itemId: number) => invoke<ArrayBuffer | number[]>("note_item_icon", { itemId }),
  /** Without `id` the invoking note window is resized; the settings popup names its note. */
  noteMatchNeighborSize: (id?: number) => invoke<"matched" | "noNeighbor" | "noRoom">("note_match_neighbor_size", { id }),
  /** Opens (`open: true`) or closes the note's settings popup beside it. Resolves to whether it is open now. */
  notePanelToggle: (id: number, open: boolean) => invoke<boolean>("note_panel_toggle", { id, open }),
  /** Called by the popup: the size its content needs. The first call shows the window. */
  notePanelFit: (width: number, height: number) => invoke<void>("note_panel_fit", { width, height }),
  notePanelClose: () => invoke<void>("note_panel_close"),
  noteDelete: (id: number) => invoke<void>("note_delete", { id }),
  /** Opens an http(s)/mailto link from a note in the default app. */
  noteOpenUrl: (url: string) => invoke<void>("note_open_url", { url }),
  /** Raw bytes go in the request body, not as a JSON number array. */
  blobPut: (bytes: Uint8Array) => invoke<{ hash: string; url: string }>("blob_put", bytes),
};

/** Stored images are served by the Rust `mmblob://` protocol (Windows maps it to http://mmblob.localhost). */
export function blobUrl(kind: "thumb" | "preview" | "orig", hash: string): string {
  return `http://mmblob.localhost/${kind}/${hash}`;
}

export type ShortcutAction = "flyout" | "newNote" | "toggleNotes";
export type NoteFilter = "all" | "desktop" | "hidden" | "trash";
export type NoteSort = "updated" | "created" | "color";
export type Skin = "fluent" | "paper" | "neon" | "aurora" | "pop";
export type Mode = "system" | "light" | "dark";
export type ClipboardTabDisplay = "text" | "icon";

export interface ClipboardColors {
  background?: string | null;
  text?: string | null;
  accent?: string | null;
}

export interface AutostartStatus {
  /** null means the OS state is unknown, never silently treat this as off. */
  autostart: boolean | null;
  autostartError?: string | null;
  autostartBusy?: boolean;
  autostartRevision?: number;
}

export interface AppSettings extends AutostartStatus {
  theme: Skin;
  mode: Mode;
  fontSize: number;
  noteTitleAlwaysVisible: boolean;
  /** Magnetic edges between note windows. Absent on older backends, which always snapped. */
  noteSnap?: boolean;
  /** Opt-in Mica backdrop for library/settings (Windows 11 + Fluent only). */
  windowMica: boolean;
  /** Read-only: Windows 11 build 22000+. */
  micaSupported: boolean;
  language: string;
  resolvedLanguage: string;
  systemLanguage: string;
  retentionDays: number;
  maxItems: number;
  captureImages: boolean;
  excludedApps: string[];
  appRules?: AppRule[];
  /** Optional clipboard-only overrides; empty/null fields use the theme defaults. */
  clipboardColors?: ClipboardColors;
  /** Clipboard filter labels; old settings keep text labels. */
  clipboardTabDisplay?: ClipboardTabDisplay;
  defaultNoteColor?: NoteColor;
  defaultNoteTransparent?: boolean;
  defaultNoteOpacity?: number;
  defaultNoteBg?: NoteBackground | null;
  defaultNoteBgChoices?: string[];
  noteBackgrounds?: string[];
  customAppIcon?: string | null;
}

export type AppSettingsPatch = Partial<Omit<AppSettings, "autostartError" | "autostartBusy" | "autostartRevision" | "excludedApps" | "appRules">> & {
  clearDefaultNoteBg?: boolean;
  clearCustomAppIcon?: boolean;
};

export interface ExclusionCandidate {
  exe: string;
  name: string;
}

export interface ExclusionCandidates {
  running: ExclusionCandidate[];
  recent: ExclusionCandidate[];
}

export interface AppInfo {
  version: string;
  dataDir: string;
  capturePaused: boolean;
}

export interface CaptureHealth {
  queuedItems: number;
  queuedBytes: number;
  maxQueuedItems: number;
  maxQueuedBytes: number;
  skippedCount: number;
  failedCount: number;
  workerRestarts: number;
  lastSuccessAt: number | null;
  lastErrorCode: string | null;
  workerRunning: boolean;
}

export interface BackupStatus {
  lastSuccessMs: number | null;
  lastSuccessName: string | null;
  lastFailureMs: number | null;
  lastError: string | null;
}

export type StorageCategory = "database" | "originals" | "thumbnails" | "previews" | "backups" | "drafts" | "logs" | "other";

export interface StorageUsagePart {
  category: StorageCategory;
  /** Logical file length in bytes; a decimal string to preserve u64 precision. */
  bytes: string;
  files: number;
  failed: number;
  skipped: number;
  complete: boolean;
}

export interface StorageUsage {
  root: string;
  measuredAtMs: number;
  durationMs: number;
  totalBytes: string;
  fileCount: number;
  categories: StorageUsagePart[];
  complete: boolean;
  failed: number;
  skipped: number;
  limitReached: boolean;
  excludedWebViewData: true;
}

export const settingsApi = {
  autostartRefresh: () => invoke<AutostartStatus>("autostart_refresh"),
  autostartSet: (enabled: boolean) => invoke<AutostartStatus>("autostart_set", { enabled }),
  storageUsage: () => invoke<StorageUsage>("data_storage_usage"),
  captureHealth: () => invoke<CaptureHealth>("capture_health"),
  backupStatus: () => invoke<BackupStatus>("data_backup_status"),
  appInfo: () => invoke<AppInfo>("app_info"),
  getAll: settingsReader.get,
  update: (patch: AppSettingsPatch) => settingsReader.change(() => invoke<AppSettings>("settings_update", { patch })),
  listExclusionCandidates: () => invoke<ExclusionCandidates>("list_exclusion_candidates"),
  pickExcludedApp: () => invoke<string | null>("pick_excluded_app"),
  setAppExclusion: (exe: string, excluded: boolean) =>
    settingsReader.change(() => invoke<string[]>("set_app_exclusion", { exe, excluded })),
  upsertAppRule: (exe: string, exclude: boolean, autoTagIds: number[]) =>
    settingsReader.change(() => invoke<AppRule[]>("upsert_app_rule", { exe, exclude, autoTagIds })),
  removeAppRule: (exe: string) =>
    settingsReader.change(() => invoke<AppRule[]>("remove_app_rule", { exe })),
  pickBackgrounds: () => settingsReader.change(() => invoke<AppSettings | null>("settings_pick_backgrounds")),
  backgroundFromClipboard: () => settingsReader.change(() => invoke<AppSettings>("settings_background_from_clipboard")),
  removeBackground: (hash: string) => settingsReader.change(() => invoke<AppSettings>("settings_remove_background", { hash })),
  applyBackgroundAll: (background: NoteBackground | null, choices?: string[]) => settingsReader.change(() => invoke<number>("notes_apply_background_all", { background, choices })),
  applyColorAll: (color: NoteColor) => settingsReader.change(() => invoke<number>("notes_apply_color_all", { color })),
  applyTransparencyAll: (transparent: boolean) => settingsReader.change(() => invoke<number>("notes_apply_transparency_all", { transparent })),
  notesCountActive: () => invoke<number>("notes_count_active"),
  applyOpacityAll: (opacity: number) => settingsReader.change(() => invoke<number>("notes_apply_opacity_all", { opacity })),
  pickAppIcon: () => settingsReader.change(() => invoke<AppSettings | null>("settings_pick_app_icon")),
  appIconFromClipboard: () => settingsReader.change(() => invoke<AppSettings>("settings_app_icon_from_clipboard")),
  setPaused: (paused: boolean) => invoke<void>("capture_set_paused", { paused }),
  shortcuts: () => invoke<{ action: ShortcutAction; accelerator: string }[]>("shortcuts_get"),
  shortcutSet: (action: ShortcutAction, accelerator: string) => invoke<string>("shortcut_set", { action, accelerator }),
  shortcutReset: (action: ShortcutAction) => invoke<string>("shortcut_reset", { action }),
  shortcutsSuspend: () => invoke<void>("shortcuts_suspend"),
  shortcutsResume: () => invoke<void>("shortcuts_resume"),
  openFolder: () => invoke<void>("data_open_folder"),
  openLibrary: () => invoke<void>("open_panel", { panel: "library" }),
  openLogs: () => invoke<void>("data_open_logs"),
  openLicenses: () => invoke<void>("open_licenses"),
  openUpdatePage: () => invoke<void>("open_update_page"),
  copyDiagnostics: () => invoke<void>("diagnostics_copy"),
  backup: () => invoke<string>("data_backup"),
  clipsClear: (includePinned: boolean) => invoke<number>("clips_clear", { includePinned }),
  exportZip: () => invoke<TransferSummary | null>("data_export"),
  importZip: () => invoke<TransferSummary | null>("data_import"),
  backups: () => invoke<BackupInfo[]>("data_backups"),
  /** Restarts the app on success; resolves false if the file picker was cancelled. */
  restore: (name?: string) => invoke<boolean>("data_restore", { name }),
};

export interface TransferSummary {
  notes: number;
  clips: number;
  images: number;
  // Import/export: referenced images absent from the source archive and/or local store.
  missingImages?: number;
  // Export: notes left out because they exceed the document limits.
  skippedNotes?: number;
}

export interface BackupInfo {
  name: string;
  size: number;
  modifiedMs: number;
}

export type NoteBatchAction = "show" | "hide" | "trash" | "restore" | "purge";
export interface BatchResult { completed: number[]; failed: { id: number; error: string }[] }

export const libraryApi = {
  bulk: (ids: number[], action: NoteBatchAction) => invoke<BatchResult>("notes_bulk", { ids, action }),
  trashIds: () => invoke<number[]>("notes_trash_ids"),
  page: (filter: NoteFilter, query: string, sort: NoteSort, offset: number, limit = PAGE_SIZE) =>
    invoke<Page<NoteSummary>>("notes_page", { filter, query, sort, offset, limit }),
  /** True while "hide all notes" is active: notes keep `visible` but are not on the desktop. */
  allHidden: () => invoke<boolean>("notes_all_hidden"),
  show: (id: number) => invoke<void>("note_show", { id }),
  hide: (id: number) => invoke<void>("note_hide", { id }),
  rename: (id: number, title: string) => invoke<Note>("note_patch", { id, patch: { title } }),
  trash: (id: number) => invoke<void>("note_delete", { id }),
  restore: (id: number) => invoke<void>("note_restore", { id }),
  purge: (id: number) => invoke<void>("note_purge", { id }),
  create: () => invoke<Note>("note_create", {}),
  openPanel: (panel: "library" | "settings") => invoke<void>("open_panel", { panel }),
};

export { displayAccelerator } from "./shortcutLabels.ts";
