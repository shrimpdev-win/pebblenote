import { expect, type Page } from "@playwright/test";

/** Implements the installed @tauri-apps/api/mocks callback/metadata contract before App loads.
 * Only the transport and native lifecycle are mocked: App, React, TipTap, CSS and DOM are real.
 */
/** Settings > Background: one confirmed "apply to existing notes" (PRD-0.2 D-02). */
export async function applyToExisting(page: Page, parts: ("Color" | "Background image" | "Paper opacity" | "Transparent mode")[]) {
  await page.getByRole("button", { name: "Apply to existing notes…", exact: true }).click();
  const panel = applyPanel(page);
  for (const part of parts) await panel.getByRole("checkbox", { name: part, exact: true }).check();
  await expect(panel.getByText("1 note will change.", { exact: false })).toBeVisible();
  await panel.getByRole("button", { name: "Apply", exact: true }).click();
}

export const applyPanel = (page: Page) => page.getByRole("group", { name: "What to change", exact: true });

/** Settings: opens the "Advanced settings (n)" fold of the section on screen, in any language;
 * no-op when it is already open. Its rows are mounted only while the fold is open. */
export async function openAdvancedSettings(page: Page) {
  const fold = page.locator('main details[class*="_advanced_"]');
  if (!(await fold.evaluate((element) => (element as HTMLDetailsElement).open))) await fold.locator(":scope > summary").click();
  await expect(fold.locator(':scope > [class*="_card_"]')).toBeVisible();
}

/** A change made to the note from another window (its settings popup, the library): the mock
 * stores the patch and emits `note://changed`, as the backend does. Use it on a `note-1` page. */
export const patchNote = (page: Page, patch: Record<string, unknown>) =>
  page.evaluate((patch) => (window as any).__TAURI_INTERNALS__.invoke("note_patch", { id: 1, patch }), patch);

/** The note header's Settings button (English). */
export const noteSettingsButton = (page: Page) =>
  page.getByRole("button", { name: "Settings for this note (colour, background, placement)", exact: true });

/** The note header's button that opens the note library (English). Not drawn on the narrowest notes. */
export const noteLibraryButton = (page: Page) =>
  page.getByRole("button", { name: "Open the note library (all notes, hidden notes)", exact: true });
/** The padlock that turns the edit lock of a note on. */
export const noteLockButton = (page: Page) =>
  page.getByRole("button", { name: "Lock editing", exact: true });

/** The settings popup (`notepanel-1`): opens its "More" fold; no-op when it is already open. */
export async function openPanelMore(page: Page) {
  const more = page.locator('[data-note-panel] button[aria-controls="np-more"]');
  if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
  await expect(page.locator("#np-more")).toBeVisible();
}

/** Holds every later call of `cmd` before it reaches the mock, until `releaseCommand`. */
export const holdCommand = (page: Page, cmd: string) => page.evaluate((cmd) => {
  const target = window as any;
  target.__held ??= {};
  if (target.__held[cmd]) { target.__held[cmd].hold = true; return; }
  const state = target.__held[cmd] = { hold: true, pending: [] as (() => void)[] };
  const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
  target.__TAURI_INTERNALS__.invoke = async (name: string, args: any = {}) => {
    if (name === cmd && state.hold) await new Promise<void>((resolve) => state.pending.push(resolve));
    return invoke(name, args);
  };
}, cmd);
export const heldCommands = (page: Page, cmd: string) => page.evaluate((cmd) => (window as any).__held?.[cmd]?.pending.length ?? 0, cmd);
export const releaseCommand = (page: Page, cmd: string) => page.evaluate((cmd) => {
  const state = (window as any).__held[cmd];
  state.hold = false;
  state.pending.splice(0).forEach((resolve: () => void) => resolve());
}, cmd);

export async function openApp(page: Page, label: "flyout" | "tagpanel" | "bulkpanel" | "settings" | "library" | "note-1" | "notepanel-1" | "welcome", options: {
  items?: { id?: number; path?: string; label?: string; missing?: boolean }[];
  theme?: string; mode?: "light" | "dark"; fontSize?: number;
  draft?: object; nativeDraft?: object; localAfter?: number | null;
  checkpoint?: string; draftRead?: string; save?: string;
  note?: object; notes?: object[]; settings?: object; clips?: object[];
  tags?: { id?: number; name: string; color?: string; sortOrder?: number; clipCount?: number }[];
  tagFilter?: { tagIds: number[]; untaggedOnly: boolean };
  bulkState?: { active?: boolean; count?: number; available?: number; busy?: boolean; selectedIds?: number[] };
  shortcuts?: { action: string; accelerator: string }[];
  generation?: string;
  exclusionCandidates?: {
    running?: { exe: string; name: string }[];
    recent?: { exe: string; name: string }[];
  };
  holdNoteReads?: boolean; holdSettingsReads?: boolean; holdSurface?: boolean;
  waitForNoteReady?: boolean; failSurfaceTimes?: number;
  failNoteGetTimes?: number; failDraftGetTimes?: number; failSettingsGetTimes?: number;
  failListenEvents?: Record<string, number>;
  waitForView?: boolean;
  emitNoteSaveEvents?: boolean;
} = {}) {
  await page.addInitScript(({ label, options }) => {
    const target = window as any;
    target.__PEBBLE_NOTE_GENERATION__ = options.generation ?? "42";
    let sequence = 0;
    const callbacks = new Map<number, (event: any) => void>();
    const listeners = new Map<string, Set<number>>();
    const ack = new Map<number, (success: boolean) => void>();
    const empty = JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] });
    const note = { id: 1, title: "", doc: empty, contentText: "", contentMd: "", images: [], imageCount: 0, color: "yellow", alwaysOnTop: false, visible: true, deletedAt: null, createdAt: 1, updatedAt: 1, bgHash: null as string | null, bgChoices: [] as string[], bgTint: 82, bgBlur: false, bgPos: 50 };
    Object.assign(note, options.note);
    if (note.bgHash && !Object.prototype.hasOwnProperty.call(options.note ?? {}, "bgChoices")) note.bgChoices = [note.bgHash];
    type MockAppRule = { exe: string; exclude: boolean; autoTagIds: number[] };
    const normalizeTagIds = (ids: unknown): number[] => {
      if (!Array.isArray(ids)) return [];
      return [...new Set(ids.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0))].sort((a, b) => a - b);
    };
    const sameExe = (a: string, b: string) => {
      const ka = a.trim().toLowerCase();
      const kb = b.trim().toLowerCase();
      return ka.length > 0 && ka === kb;
    };
    const validateExe = (raw: unknown): string | null => {
      const value = typeof raw === "string" ? raw : "";
      const trimmed = value.trim();
      const stem = trimmed.slice(0, -4);
      const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
      const tokens = stem.split(/\s+/).filter(Boolean);
      const isCliFlag = (tok: string) => tok.startsWith("--") || /^-[A-Za-z]+$/.test(tok);
      const valid =
        !/[\u0000-\u001f\u007f-\u009f]/.test(value) &&
        trimmed.length > 4 &&
        [...trimmed].length <= 255 &&
        !trimmed.includes("..") &&
        !/[\\/:*?"<>|]/.test(trimmed) &&
        /\.exe$/i.test(trimmed) &&
        stem.length > 0 &&
        !stem.startsWith(".") &&
        !stem.endsWith(".") &&
        !/\s$/.test(stem) &&
        stem.trim().length > 0 &&
        !(tokens.length > 1 && (/\.exe$/i.test(tokens[0]) || tokens.slice(1).some((tok) => isCliFlag(tok) || /\.exe$/i.test(tok)))) &&
        !reserved.test(stem);
      return valid ? `${stem}.exe` : null;
    };
    const syncRulesWithExcluded = (excluded: string[], existingRules?: MockAppRule[]): MockAppRule[] => {
      const rules: MockAppRule[] = existingRules
        ? existingRules.map((rule) => ({ exe: rule.exe, exclude: Boolean(rule.exclude), autoTagIds: normalizeTagIds(rule.autoTagIds) }))
        : excluded.map((exe) => ({ exe, exclude: true, autoTagIds: [] }));
      for (const exe of excluded) {
        const match = rules.find((rule) => rule.exe === exe || sameExe(rule.exe, exe));
        if (match) match.exclude = true;
        else rules.push({ exe, exclude: true, autoTagIds: [] });
      }
      return rules;
    };
    const settings = { autostart: false, theme: options.theme ?? "fluent", mode: options.mode ?? "light", fontSize: options.fontSize ?? 13, windowMica: false, micaSupported: false, noteTitleAlwaysVisible: false, noteSnap: true, language: "en", resolvedLanguage: "en", systemLanguage: "en", retentionDays: 3, maxItems: 5000, captureImages: true, excludedApps: [] as string[], appRules: [] as MockAppRule[] };
    Object.assign(settings, options.settings);
    const hasExplicitAppRules = Object.prototype.hasOwnProperty.call(options.settings ?? {}, "appRules");
    settings.appRules = syncRulesWithExcluded(settings.excludedApps, hasExplicitAppRules ? settings.appRules : undefined);
    settings.excludedApps = settings.appRules.filter((rule) => rule.exclude).map((rule) => rule.exe);
    const snapshotSettings = () => ({
      ...settings,
      excludedApps: [...settings.excludedApps],
      appRules: settings.appRules.map((rule) => ({ exe: rule.exe, exclude: rule.exclude, autoTagIds: [...rule.autoTagIds] })),
    });
    const defaultShortcuts = [
      { action: "flyout", accelerator: "Ctrl+Shift+V" },
      { action: "newNote", accelerator: "Ctrl+Shift+M" },
      { action: "toggleNotes", accelerator: "Ctrl+Shift+H" },
    ];
    const shortcuts = (options.shortcuts ?? defaultShortcuts).map((entry) => ({ ...entry }));
    const health = { queuedItems: 2, queuedBytes: 1024, maxQueuedItems: 32, maxQueuedBytes: 67108864, skippedCount: 3, failedCount: 1, workerRestarts: 1, lastSuccessAt: 1000, lastErrorCode: "queue_overloaded", workerRunning: true };
    const clip = (id: number, preview: string) => ({ id, preview, kind: "text", blobHash: null, width: null, height: null, isCapture: false, originUrl: null, sourceExe: "Editor.exe", sourceTitle: null, pinned: false, copyCount: 1, useCount: 0, byteSize: 10, createdAt: 1, lastUsedAt: 1, hasHtml: false, tagIds: [] as number[] });
    // Unspecified timestamps preserve a fixture's intended presentation order.
    const clips = options.clips?.map((item, index, all) => ({ ...clip(index + 1, `Clip ${index + 1}`), lastUsedAt: all.length - index, ...item }));
    const tags = (options.tags ?? []).map((t, index) => ({ id: t.id ?? index + 1, name: t.name, color: t.color ?? "#2563eb", sortOrder: t.sortOrder ?? index, clipCount: t.clipCount ?? 0 }));
    let nextTagId = tags.reduce((max, t) => Math.max(max, t.id), 0) + 1;
    let tagFilter = options.tagFilter ? { tagIds: [...options.tagFilter.tagIds], untaggedOnly: Boolean(options.tagFilter.untaggedOnly) } : { tagIds: [] as number[], untaggedOnly: false };
    let tagPanelOpen = label === "tagpanel";
    let bulkState = {
      active: label === "bulkpanel",
      count: options.bulkState?.count ?? (options.bulkState?.selectedIds?.length ?? 0),
      available: options.bulkState?.available ?? (clips?.length ?? 0),
      busy: Boolean(options.bulkState?.busy),
      selectedIds: [...(options.bulkState?.selectedIds ?? [])],
      ...(options.bulkState ?? {}),
    };
    if (options.bulkState?.selectedIds && options.bulkState.count === undefined) {
      bulkState.count = options.bulkState.selectedIds.length;
    }
    const mock = target.__mock = {
      calls: [] as { cmd: string; args: any }[], settings, note, health, clips, tags, tagFilter, bulkState, shortcuts,
      bulkPanelNative: false, bulkPanelFits: [] as { width: number; height: number }[],
      notes: options.notes?.map((entry, index) => ({ ...note, id: index + 1, title: `Note ${index + 1}`, ...entry })),
      exclusionCandidates: {
        running: (options.exclusionCandidates?.running ?? []).map((entry) => ({ ...entry })),
        recent: (options.exclusionCandidates?.recent ?? []).map((entry) => ({ ...entry })),
      },
      listCandidates: "ok" as "ok" | "fail" | "hold",
      listCandidatesError: "injected_candidates_error",
      pendingCandidates: [] as { resolve: (value?: any) => void; reject: (error: Error) => void }[],
      pickExcludedApp: "cancel" as "cancel" | "fail" | "hold" | string,
      pickExcludedAppError: "Could not find a local executable (.exe) target for this shortcut.",
      pendingPickExcludedApp: [] as { resolve: (value: string | null) => void; reject: (error: Error) => void }[],
      setAppExclusion: "ok" as "ok" | "fail" | "hold",
      upsertAppRule: "inherit" as "inherit" | "ok" | "fail" | "hold",
      removeAppRule: "inherit" as "inherit" | "ok" | "fail" | "hold",
      setAppExclusionError: "injected_exclusion_write_error",
      pendingExclusionUpdates: [] as { resolve: () => void; reject: (error: Error) => void }[],
      bulk: "ok", bulkFailures: [] as number[], pendingBulk: [] as (() => void)[], pinMany: "ok",
      saveZip: "ok", pendingZip: [] as (() => void)[],
      save: options.save ?? "ok", hidden: false, pendingSaves: [] as (() => void)[],
      checkpoint: options.checkpoint ?? "ok", draftRead: options.draftRead ?? "ok",
      nativeDraft: options.nativeDraft ? { draft: options.nativeDraft, session: "previous-renderer", revision: 1, fingerprint: "persisted" } : null as any,
      localAfter: options.localAfter === undefined ? 0 : options.localAfter,
      draftSession: "", draftRevision: 0, pendingDrafts: [] as (() => void)[],
      holdAcks: false, pendingAcks: [] as { request: number; reject: (error: Error) => void }[],
      upload: "ok", pendingUploads: [] as (() => void)[], copyPath: "ok",
      pendingLists: [] as { query: any; resolve: (rows: any[]) => void }[], holdLists: false,
      holdSettings: false, pendingSettings: [] as (() => void)[],
      holdSettingsReads: options.holdSettingsReads ?? false, pendingSettingsReads: [] as (() => void)[],
      holdNoteReads: options.holdNoteReads ?? false, pendingNoteReads: [] as (() => void)[],
      holdSurface: options.holdSurface ?? false, pendingSurfaces: [] as (() => void)[],
      failSurfaceTimes: options.failSurfaceTimes ?? 0,
      failNoteGetTimes: options.failNoteGetTimes ?? 0,
      failDraftGetTimes: options.failDraftGetTimes ?? 0,
      failSettingsGetTimes: options.failSettingsGetTimes ?? 0,
      failListenEvents: { ...(options.failListenEvents ?? {}) } as Record<string, number>,
      surfaces: [] as any[], appliedSurfaces: [] as any[],
      deskPin: "ok", itemPick: "ok",
      items: (options.items ?? []).map((item, index) => ({ id: index + 1, path: `C:\\Items\\item${index + 1}`, label: `Item ${index + 1}`, missing: false, ...item })),
      apply: "ok", pendingApplies: [] as (() => void)[],
      matchSize: "matched",
      /** The note settings popup: open state, and the sizes its page reported. */
      panelOpen: label === "notepanel-1", panelFits: [] as { width: number; height: number }[], clipboard: null as string | null,
      emit(event: string, payload: unknown) { for (const id of listeners.get(event) ?? []) callbacks.get(id)?.({ event, payload, id }); },
      releaseSaves() { mock.save = "ok"; mock.pendingSaves.splice(0).forEach((resolve) => resolve()); },
      releaseDrafts() { mock.checkpoint = "ok"; mock.pendingDrafts.splice(0).forEach((resolve) => resolve()); },
      releaseNoteReads() { mock.holdNoteReads = false; mock.pendingNoteReads.splice(0).forEach((resolve) => resolve()); },
      releaseSettingsReads() { mock.holdSettingsReads = false; mock.pendingSettingsReads.splice(0).forEach((resolve) => resolve()); },
      releaseSurfaces() { mock.holdSurface = false; mock.pendingSurfaces.splice(0).forEach((resolve) => resolve()); },
    };
    if (options.draft) localStorage.setItem("pn.note.draft.1", JSON.stringify(options.draft));
    target.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener(_event: string, id: number) { callbacks.delete(id); } };
    target.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label }, currentWebview: { windowLabel: label, label } },
      transformCallback(callback: (event: any) => void) { const id = ++sequence; callbacks.set(id, callback); return id; },
      unregisterCallback(id: number) { callbacks.delete(id); },
      runCallback(id: number, event: any) { callbacks.get(id)?.(event); },
      async invoke(cmd: string, args: any = {}) {
        mock.calls.push({ cmd, args });
        if (cmd === "plugin:event|listen") {
          if ((mock.failListenEvents[args.event] ?? 0) > 0) {
            mock.failListenEvents[args.event]--;
            throw new Error(`injected_listen_error:${args.event}`);
          }
          if (!listeners.has(args.event)) listeners.set(args.event, new Set());
          listeners.get(args.event)!.add(args.handler);
          return args.handler;
        }
        if (cmd === "plugin:event|unlisten") { listeners.get(args.event)?.delete(args.eventId ?? args.id); return; }
        if (cmd === "plugin:event|emit") { mock.emit(args.event, args.payload); return; }
        if (cmd === "settings_get_all") {
          if (mock.failSettingsGetTimes > 0) {
            mock.failSettingsGetTimes--;
            throw new Error("injected_settings_read_error");
          }
          const result = snapshotSettings();
          if (mock.holdSettingsReads) await new Promise<void>((resolve) => mock.pendingSettingsReads.push(resolve));
          return result;
        }
        if (cmd === "autostart_refresh" || cmd === "autostart_set") {
          const startup = settings as any;
          if (cmd === "autostart_set") {
            startup.autostart = args.enabled;
            startup.autostartError = null;
            startup.autostartBusy = false;
            startup.autostartRevision = (startup.autostartRevision ?? 0) + 1;
          }
          const status = { autostart: startup.autostart, autostartError: startup.autostartError ?? null,
            autostartBusy: startup.autostartBusy ?? false, autostartRevision: startup.autostartRevision ?? 0 };
          mock.emit("autostart://changed", status);
          return status;
        }
        if (cmd === "note_surface_ready") {
          const surface = document.querySelector<HTMLElement>("[data-note-surface]");
          mock.surfaces.push({
            args, background: surface ? getComputedStyle(surface).backgroundColor : null,
            title: surface?.querySelector<HTMLInputElement>("input")?.value ?? null,
            skin: document.documentElement.dataset.skin ?? null,
            theme: document.documentElement.dataset.theme ?? null,
            alert: surface?.querySelector('[role="alert"]')?.textContent ?? null,
            editable: surface?.querySelector(".tiptap")?.getAttribute("contenteditable") ?? null,
          });
          if (mock.failSurfaceTimes > 0) {
            mock.failSurfaceTimes--;
            throw new Error("injected_surface_error");
          }
          if (mock.holdSurface) await new Promise<void>((resolve) => mock.pendingSurfaces.push(resolve));
          mock.appliedSurfaces.push(args);
          return;
        }
        if (cmd === "note_panel_toggle") {
          mock.panelOpen = args.open ?? !mock.panelOpen;
          mock.emit("notepanel://state", { id: args.id, open: mock.panelOpen });
          return mock.panelOpen;
        }
        if (cmd === "note_panel_fit") { mock.panelFits.push({ width: args.width, height: args.height }); return; }
        if (cmd === "note_panel_close") { mock.panelOpen = false; return; }
        if (cmd === "note_desk_attach" || cmd === "note_desk_detach") {
          if (mock.deskPin === "fail") throw new Error("injected_desk_pin_error");
          (note as any).desk = cmd === "note_desk_attach";
          if ((note as any).desk) note.alwaysOnTop = false;
          mock.emit("note://changed", { id: note.id });
          return;
        }
        if (cmd === "note_items_list") return mock.items.map((item) => ({ ...item }));
        if (cmd === "note_items_pick") {
          if (mock.itemPick === "cancel") return mock.items.map((item) => ({ ...item }));
          if (mock.itemPick === "full") throw new Error("A note can hold up to 60 icons.");
          const picked = args.folders ? "C:\\Projects\\Site" : "C:\\Tools\\Editor.lnk";
          mock.items.push({ id: mock.items.reduce((max, item) => Math.max(max, item.id), 0) + 1, path: picked,
            label: args.folders ? "Site" : "Editor", missing: false });
          mock.emit("note://items", { id: args.id });
          return mock.items.map((item) => ({ ...item }));
        }
        if (cmd === "note_item_open" || cmd === "note_item_reveal") {
          if (mock.items.find((item) => item.id === args.itemId)?.missing) throw new Error("The registered file or folder can't be found.");
          return;
        }
        if (cmd === "note_item_remove") {
          mock.items.splice(mock.items.findIndex((item) => item.id === args.itemId), 1);
          mock.emit("note://items", { id: note.id });
          return;
        }
        if (cmd === "note_item_move") {
          const [moved] = mock.items.splice(mock.items.findIndex((item) => item.id === args.itemId), 1);
          mock.items.splice(args.index, 0, moved);
          mock.emit("note://items", { id: note.id });
          return;
        }
        if (cmd === "note_item_icon") {
          if (mock.items.find((item) => item.id === args.itemId)?.missing) throw new Error("shell icon: not found");
          // A 1x1 transparent PNG, as raw bytes like the backend's binary response.
          const png = atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==");
          return Uint8Array.from(png, (char) => char.charCodeAt(0)).buffer;
        }
        if (cmd === "settings_update") {
          const { excludedApps: _ignoredExcludedApps, appRules: _ignoredAppRules, ...writablePatch } = args.patch ?? {};
          Object.assign(settings, writablePatch);
          if (writablePatch.clearDefaultNoteBg) {
            (settings as any).defaultNoteBg = null;
            (settings as any).defaultNoteBgChoices = [];
          }
          if (writablePatch.clearCustomAppIcon) (settings as any).customAppIcon = null;
          const result = snapshotSettings(); mock.emit("settings://changed", result);
          if (mock.holdSettings) await new Promise<void>((resolve) => mock.pendingSettings.push(resolve));
          return result;
        }
        if (cmd === "list_exclusion_candidates") {
          if (label !== "settings") throw new Error("This action is not allowed from this window.");
          if (mock.listCandidates === "hold") {
            const override = await new Promise<any>((resolve, reject) => mock.pendingCandidates.push({ resolve, reject }));
            if (override) return override;
          }
          if (mock.listCandidates === "fail") throw new Error(mock.listCandidatesError);
          return {
            running: mock.exclusionCandidates.running.map((entry: any) => ({ ...entry })),
            recent: mock.exclusionCandidates.recent.map((entry: any) => ({ ...entry })),
          };
        }
        if (cmd === "pick_excluded_app") {
          if (label !== "settings") throw new Error("This action is not allowed from this window.");
          if (mock.pickExcludedApp === "hold") {
            return await new Promise<string | null>((resolve, reject) => mock.pendingPickExcludedApp.push({ resolve, reject }));
          }
          if (mock.pickExcludedApp === "fail") throw new Error(mock.pickExcludedAppError);
          return mock.pickExcludedApp === "cancel" ? null : mock.pickExcludedApp;
        }
        if (cmd === "set_app_exclusion") {
          if (!(label === "settings" || (label === "flyout" && args.excluded === true))) {
            throw new Error("This action is not allowed from this window.");
          }
          const raw = typeof args.exe === "string" ? args.exe : "";
          const normalized = validateExe(raw);
          if (args.excluded && !normalized) throw new Error("Choose or enter a valid executable file (.exe).");
          if (mock.setAppExclusion === "hold") {
            await new Promise<void>((resolve, reject) => mock.pendingExclusionUpdates.push({ resolve, reject }));
          }
          if (mock.setAppExclusion === "fail") throw new Error(mock.setAppExclusionError);
          const exe = args.excluded ? normalized! : raw;
          const key = exe.trim().toLowerCase();
          const currentApps: string[] = [...settings.excludedApps];
          const rules = syncRulesWithExcluded(currentApps, settings.appRules);
          if (args.excluded) {
            if (!currentApps.some((item) => item.trim().toLowerCase() === key)) currentApps.push(exe);
            const match = rules.find((rule) => rule.exe === exe || sameExe(rule.exe, exe));
            if (match) match.exclude = true;
            else rules.push({ exe, exclude: true, autoTagIds: [] });
          } else {
            for (let i = currentApps.length - 1; i >= 0; i--) {
              if (currentApps[i] === raw || (key && currentApps[i].trim().toLowerCase() === key)) {
                currentApps.splice(i, 1);
              }
            }
            for (let i = rules.length - 1; i >= 0; i--) {
              if (rules[i].exe === raw || sameExe(rules[i].exe, raw)) {
                if (rules[i].autoTagIds.length === 0) rules.splice(i, 1);
                else rules[i].exclude = false;
              }
            }
          }
          settings.excludedApps = currentApps;
          settings.appRules = rules;
          const result = snapshotSettings();
          mock.emit("settings://changed", result);
          return [...currentApps];
        }
        if (cmd === "upsert_app_rule") {
          if (label !== "settings") throw new Error("This action is not allowed from this window.");
          const exe = validateExe(args.exe);
          if (!exe) throw new Error("Choose or enter a valid executable file (.exe).");
          const mode = mock.upsertAppRule === "inherit" ? mock.setAppExclusion : mock.upsertAppRule;
          if (mode === "hold") {
            await new Promise<void>((resolve, reject) => mock.pendingExclusionUpdates.push({ resolve, reject }));
          }
          if (mode === "fail") throw new Error(mock.setAppExclusionError);
          const rules = syncRulesWithExcluded(settings.excludedApps, settings.appRules);
          const exclude = Boolean(args.exclude);
          const autoTagIds = normalizeTagIds(args.autoTagIds);
          const existing = rules.find((rule) => rule.exe === exe || sameExe(rule.exe, exe));
          if (existing) {
            existing.exclude = exclude;
            existing.autoTagIds = autoTagIds;
          } else {
            rules.push({ exe, exclude, autoTagIds });
          }
          settings.appRules = rules;
          settings.excludedApps = rules.filter((rule) => rule.exclude).map((rule) => rule.exe);
          const result = snapshotSettings();
          mock.emit("settings://changed", result);
          return result.appRules;
        }
        if (cmd === "remove_app_rule") {
          if (label !== "settings") throw new Error("This action is not allowed from this window.");
          const raw = typeof args.exe === "string" ? args.exe : "";
          const mode = mock.removeAppRule === "inherit" ? mock.setAppExclusion : mock.removeAppRule;
          if (mode === "hold") {
            await new Promise<void>((resolve, reject) => mock.pendingExclusionUpdates.push({ resolve, reject }));
          }
          if (mode === "fail") throw new Error(mock.setAppExclusionError);
          const rules = syncRulesWithExcluded(settings.excludedApps, settings.appRules)
            .filter((rule) => rule.exe !== raw && !sameExe(rule.exe, raw));
          settings.appRules = rules;
          settings.excludedApps = rules.filter((rule) => rule.exclude).map((rule) => rule.exe);
          const result = snapshotSettings();
          mock.emit("settings://changed", result);
          return result.appRules;
        }
        if (cmd === "settings_remove_background") {
          const s = settings as any;
          s.noteBackgrounds = (s.noteBackgrounds ?? []).filter((h: string) => h !== args.hash);
          const choices = (s.defaultNoteBgChoices?.length ? s.defaultNoteBgChoices : (s.defaultNoteBg ? [s.defaultNoteBg.hash] : []))
            .filter((h: string) => h !== args.hash);
          s.defaultNoteBgChoices = choices;
          s.defaultNoteBg = choices.length
            ? { ...(s.defaultNoteBg ?? { tint: 64, blur: false, pos: 50 }), hash: s.defaultNoteBg && choices.includes(s.defaultNoteBg.hash) ? s.defaultNoteBg.hash : choices[0] }
            : null;
          const result = { ...settings }; mock.emit("settings://changed", result);
          if (mock.holdSettings) await new Promise<void>((resolve) => mock.pendingSettings.push(resolve));
          return result;
        }
        if (["notes_apply_background_all", "notes_apply_color_all", "notes_apply_transparency_all"].includes(cmd)) {
          if (mock.apply === "fail") throw new Error("injected_apply_error");
          if (mock.apply === "hold") await new Promise<void>((resolve) => mock.pendingApplies.push(resolve));
          // A locked note keeps its appearance; the new-note defaults still change.
          const locked = Boolean((note as any).bgLocked);
          if (cmd === "notes_apply_background_all") {
            const choices = args.choices ?? (args.background ? [args.background.hash] : []);
            // Membership is deterministic here; native tests exercise random selection.
            if (!locked) Object.assign(note, { bgHash: choices[0] ?? null, bgChoices: [...choices], bgTint: args.background?.tint ?? 82, bgBlur: args.background?.blur ?? false, bgPos: args.background?.pos ?? 50 });
            (settings as any).defaultNoteBg = args.background;
            (settings as any).defaultNoteBgChoices = [...choices];
          } else if (cmd === "notes_apply_color_all") { if (!locked) note.color = args.color; (settings as any).defaultNoteColor = args.color; }
          else { if (!locked) (note as any).bgTransparent = args.transparent; (settings as any).defaultNoteTransparent = args.transparent; }
          if (!locked) mock.emit("note://changed", { id: 1 });
          mock.emit("note://changed", { id: 0 });
          mock.emit("settings://changed", { ...settings });
          return locked ? 0 : 1;
        }
        if (cmd === "notes_count_active") return (note as any).bgLocked ? 0 : 1;
        if (cmd === "app_info") return { version: "test", dataDir: "Temporary mock profile", capturePaused: false };
        if (cmd === "plugin:window|is_visible") return !mock.hidden;
        if (cmd === "shortcuts_get") return shortcuts.map((entry) => ({ ...entry }));
        if (cmd === "shortcut_set") {
          const next = typeof args.accelerator === "string" ? args.accelerator.trim() : "";
          const entry = shortcuts.find((item) => item.action === args.action);
          if (entry) entry.accelerator = next;
          return next;
        }
        if (cmd === "shortcut_reset") {
          const fallback = defaultShortcuts.find((item) => item.action === args.action)?.accelerator ?? "";
          const entry = shortcuts.find((item) => item.action === args.action);
          if (entry) entry.accelerator = fallback;
          return fallback;
        }
        if (cmd === "shortcuts_suspend" || cmd === "shortcuts_resume") return;
        if (cmd === "capture_health") return { ...health };
        if (cmd === "data_backups") return [];
        if (cmd === "data_storage_usage") return {
          root: "Temporary mock profile", measuredAtMs: 1000, durationMs: 1,
          totalBytes: "0", fileCount: 0, complete: true, failed: 0, skipped: 0, limitReached: false, excludedWebViewData: true,
          categories: ["database", "originals", "thumbnails", "previews", "backups", "drafts", "logs", "other"]
            .map((category) => ({ category, bytes: "0", files: 0, failed: 0, skipped: 0, complete: true })),
        };
        if (cmd === "data_backup_status") return { lastSuccessMs: 1000, lastSuccessName: "test.db", lastFailureMs: 500, lastError: null };
        if (cmd === "open_update_page") {
          if ((mock as any).openUpdatePage === "fail") throw new Error("injected_open_update_page_error");
          return;
        }
        if (cmd === "data_export") return { notes: 1, clips: 2, images: 3, missingImages: 4 };
        if (cmd === "notes_all_hidden" || cmd === "flyout_pinned") return false;
        if (cmd === "note_get") {
          if (mock.failNoteGetTimes > 0) {
            mock.failNoteGetTimes--;
            throw new Error("injected_note_read_error");
          }
          const result = { ...note };
          if (mock.holdNoteReads) await new Promise<void>((resolve) => mock.pendingNoteReads.push(resolve));
          return result;
        }
        if (cmd === "note_draft_get") {
          if (mock.draftRead === "fail") throw new Error("injected_draft_read_error");
          if (mock.failDraftGetTimes > 0) {
            mock.failDraftGetTimes--;
            throw new Error("injected_draft_read_error");
          }
          if (mock.draftSession !== args.session) mock.draftRevision = 0;
          mock.draftSession = args.session;
          return { checkpoint: mock.nativeDraft, localAfter: mock.localAfter };
        }
        if (cmd === "note_draft_put") {
          if (mock.checkpoint === "fail") throw new Error("injected_journal_error");
          if (mock.checkpoint === "hold") await new Promise<void>((resolve) => mock.pendingDrafts.push(resolve));
          if (mock.draftSession !== args.session || args.revision < mock.draftRevision) throw new Error("stale_draft");
          mock.draftRevision = args.revision;
          mock.nativeDraft = { draft: args.draft, session: args.session, revision: args.revision, fingerprint: `mock-${args.revision}` };
          return { fingerprint: mock.nativeDraft.fingerprint };
        }
        if (cmd === "note_patch") {
          Object.assign(note, args.patch);
          // Keeping a note on top takes it off the desktop pin, as in the backend.
          if (args.patch.alwaysOnTop) (note as any).desk = false;
          if (Object.prototype.hasOwnProperty.call(args.patch, "background")) {
            note.bgHash = args.patch.background || null;
            note.bgChoices = note.bgHash ? [note.bgHash] : [];
          }
          if (Object.prototype.hasOwnProperty.call(args.patch, "backgroundChoices")) {
            note.bgChoices = [...args.patch.backgroundChoices];
            note.bgHash = note.bgChoices[0] ?? null;
          }
          mock.emit("note://changed", { id: note.id });
          return { ...note };
        }
        // The single mock note is never hidden, so the "hidden" filter is empty.
        if (cmd === "notes_page") {
          if (!mock.notes) return { items: args.filter === "hidden" ? [] : [{ ...note, title: "Active note" }], nextOffset: null };
          const rows = mock.notes.filter((entry) => (args.filter === "trash" ? entry.deletedAt !== null : entry.deletedAt === null)
            && (args.filter !== "hidden" || !entry.visible) && (args.filter !== "desktop" || entry.visible)
            && entry.title.toLowerCase().includes((args.query ?? "").toLowerCase()));
          return { items: rows.slice(args.offset, args.offset + args.limit), nextOffset: args.offset + args.limit < rows.length ? args.offset + args.limit : null };
        }
        if (cmd === "notes_trash_ids") return (mock.notes ?? []).filter((entry) => entry.deletedAt !== null).map((entry) => entry.id);
        if (cmd === "notes_bulk") {
          if (mock.bulk === "hold") await new Promise<void>((resolve) => mock.pendingBulk.push(resolve));
          if (mock.bulk === "fail") throw new Error("injected_batch_save_error");
          const completed: number[] = [], failed: { id: number; error: string }[] = [];
          for (const id of args.ids) {
            const entry = mock.notes?.find((entry) => entry.id === id);
            if (!entry || mock.bulkFailures.includes(id) || (entry.deletedAt !== null) !== ["restore", "purge"].includes(args.action)) {
              failed.push({ id, error: "injected_note_failure" }); continue;
            }
            if (args.action === "purge") mock.notes = mock.notes?.filter((entry) => entry.id !== id);
            if (args.action === "trash") { entry.deletedAt = Date.now() as any; entry.visible = false; }
            if (args.action === "restore") { entry.deletedAt = null; entry.visible = false; }
            if (args.action === "hide") entry.visible = false;
            if (args.action === "show") entry.visible = true;
            completed.push(id);
          }
          mock.emit("note://changed", { id: 0 });
          return { completed, failed };
        }
        if (cmd === "clips_stats") return { total: clips?.length ?? 2, retentionDays: 3, capturePaused: false };
        if (cmd === "clips_list") {
          if (mock.holdLists) return new Promise((resolve) => mock.pendingLists.push({ query: args.query, resolve }));
          if (clips) {
            const rows = clips.filter((item) => {
              const tab = args.query.tab;
              const included = tab === "pinned" ? item.pinned
                : tab === "text" ? ["text", "email", "color", "code"].includes(item.kind)
                : tab === "image" ? item.kind === "image" || (item.kind === "files" && !!item.blobHash)
                : tab === "link" ? item.kind === "link"
                : tab === "code" ? item.kind === "code" : true;
              const searchable = [item.preview, item.sourceExe, item.sourceTitle, item.originUrl].join(" ").toLowerCase();
              const itemTagIds: number[] = Array.isArray((item as any).tagIds) ? (item as any).tagIds : [];
              const tagOk = args.query.untaggedOnly
                ? itemTagIds.length === 0
                : Array.isArray(args.query.tagIds) && args.query.tagIds.length > 0
                  ? args.query.tagIds.some((tid: number) => itemTagIds.includes(tid))
                  : true;
              return included && tagOk && (!args.query.pinnedOnly || item.pinned)
                && String(args.query.query ?? "").toLowerCase().split(/\s+/).every((token) => searchable.includes(token));
            }).sort((a, b) => b.lastUsedAt - a.lastUsedAt || b.id - a.id);
            return rows.slice(args.query.offset, args.query.offset + args.query.limit);
          }
          return args.query.offset || args.query.pinnedOnly || args.query.tab === "pinned" ? [] : [{ ...clip(1, args.query.query || "First clip"), lastUsedAt: 2 }, clip(2, "Second clip")];
        }
        if (cmd === "clip_detail") {
          const item = clips?.find((c) => c.id === args.id) ?? clip(args.id, "Detail clip");
          return { clip: item, fullText: (item as any).fullText ?? item.preview, ocrText: null };
        }
        if (cmd === "tags_list") {
          return tags.map((t) => ({
            ...t,
            clipCount: clips ? clips.filter((c) => ((c as any).tagIds ?? []).includes(t.id)).length : t.clipCount,
          }));
        }
        if (cmd === "tag_create") {
          const name = String(args.name ?? "").trim();
          if (!name) throw new Error("Enter a tag name.");
          if (tags.some((t) => t.name.toLowerCase() === name.toLowerCase())) throw new Error("A tag with that name already exists.");
          const created = { id: nextTagId++, name, color: args.color ?? "#2563eb", sortOrder: tags.length, clipCount: 0 };
          tags.push(created);
          mock.emit("tags://changed", null);
          return created;
        }
        if (cmd === "tag_update") {
          const existing = tags.find((t) => t.id === args.id);
          if (!existing) throw new Error("Tag not found.");
          if (args.name !== null && args.name !== undefined) {
            const next = String(args.name).trim();
            if (!next) throw new Error("Enter a tag name.");
            if (tags.some((t) => t.id !== args.id && t.name.toLowerCase() === next.toLowerCase())) throw new Error("A tag with that name already exists.");
            existing.name = next;
          }
          if (args.color) existing.color = args.color;
          mock.emit("tags://changed", null);
          return { ...existing };
        }
        if (cmd === "tag_delete") {
          const idx = tags.findIndex((t) => t.id === args.id);
          if (idx >= 0) tags.splice(idx, 1);
          clips?.forEach((c: any) => { if (Array.isArray(c.tagIds)) c.tagIds = c.tagIds.filter((id: number) => id !== args.id); });
          let rulesChanged = false;
          settings.appRules.forEach((rule) => {
            const before = rule.autoTagIds.length;
            rule.autoTagIds = rule.autoTagIds.filter((id) => id !== args.id);
            if (rule.autoTagIds.length !== before) rulesChanged = true;
          });
          if (rulesChanged) mock.emit("settings://changed", snapshotSettings());
          if (tagFilter.tagIds.includes(args.id)) {
            tagFilter = { ...tagFilter, tagIds: tagFilter.tagIds.filter((id) => id !== args.id) };
            mock.tagFilter = tagFilter;
            mock.emit("tagpanel://filter", tagFilter);
          }
          mock.emit("tags://changed", null);
          mock.emit("clip://updated", { tagDeleted: args.id });
          return idx >= 0;
        }
        if (cmd === "clip_tag_toggle") {
          const item: any = clips?.find((c) => c.id === args.clipId);
          if (item) {
            item.tagIds = Array.isArray(item.tagIds) ? item.tagIds : [];
            if (args.assigned && !item.tagIds.includes(args.tagId)) item.tagIds = [...item.tagIds, args.tagId];
            if (!args.assigned) item.tagIds = item.tagIds.filter((id: number) => id !== args.tagId);
          }
          mock.emit("tags://changed", null);
          mock.emit("clip://updated", { id: args.clipId });
          return item ? { ...item } : null;
        }
        if (cmd === "clips_tag_many") {
          let changed = 0;
          clips?.forEach((c: any) => {
            if (!args.clipIds.includes(c.id)) return;
            c.tagIds = Array.isArray(c.tagIds) ? c.tagIds : [];
            if (args.assigned && !c.tagIds.includes(args.tagId)) { c.tagIds = [...c.tagIds, args.tagId]; changed++; }
            if (!args.assigned && c.tagIds.includes(args.tagId)) { c.tagIds = c.tagIds.filter((id: number) => id !== args.tagId); changed++; }
          });
          mock.emit("tags://changed", null);
          mock.emit("clip://updated", { ids: args.clipIds });
          return changed;
        }
        if (cmd === "tag_panel_toggle") {
          tagPanelOpen = args.open === null || args.open === undefined ? !tagPanelOpen : Boolean(args.open);
          mock.emit("tagpanel://state", { open: tagPanelOpen });
          return tagPanelOpen;
        }
        if (cmd === "tag_panel_close") {
          tagPanelOpen = false;
          mock.emit("tagpanel://state", { open: false });
          return;
        }
        if (cmd === "tag_panel_fit") return;
        if (cmd === "tag_panel_get_filter") return { ...tagFilter, tagIds: [...tagFilter.tagIds] };
        if (cmd === "tag_panel_set_filter") {
          tagFilter = args.filter.untaggedOnly
            ? { tagIds: [], untaggedOnly: true }
            : { tagIds: [...new Set<number>(args.filter.tagIds ?? [])], untaggedOnly: false };
          mock.tagFilter = tagFilter;
          mock.emit("tagpanel://filter", tagFilter);
          return tagFilter;
        }
        if (cmd === "bulk_panel_sync") {
          const incoming = args.bulk ?? {};
          bulkState = {
            active: Boolean(incoming.active),
            count: Number(incoming.count ?? 0),
            available: Number(incoming.available ?? 0),
            busy: Boolean(incoming.busy),
            selectedIds: Array.isArray(incoming.selectedIds) ? [...incoming.selectedIds] : [],
          };
          mock.bulkState = bulkState;
          mock.emit("bulkpanel://state", { ...bulkState, selectedIds: [...bulkState.selectedIds] });
          return mock.bulkPanelNative ? bulkState.active : false;
        }
        if (cmd === "bulk_panel_get_state") return { ...bulkState, selectedIds: [...bulkState.selectedIds] };
        if (cmd === "bulk_panel_fit") { mock.bulkPanelFits.push({ width: args.width, height: args.height }); return; }
        if (cmd === "bulk_panel_action") {
          mock.emit("bulkpanel://action", {
            action: args.action,
            tagId: args.tagId ?? null,
            assigned: args.assigned ?? null,
            tagName: args.tagName ?? null,
          });
          return;
        }
        if (cmd === "clip_pin" && clips) {
          const item = clips.find((item) => item.id === args.id);
          if (item) item.pinned = args.pinned;
          mock.emit("clip://updated", { id: args.id });
          return;
        }
        if (cmd === "clips_pin_many") {
          if (mock.pinMany === "fail") throw new Error("injected_pin_many_error");
          clips?.forEach((item) => { if (args.ids.includes(item.id)) item.pinned = args.pinned; });
          mock.emit("clip://updated", { ids: args.ids });
          return;
        }
        if (cmd === "clips_save_zip") {
          if (mock.saveZip === "hold") await new Promise<void>((resolve) => mock.pendingZip.push(resolve));
          if (mock.saveZip === "fail") throw new Error("injected_zip_write_error");
          return mock.saveZip === "cancel" ? null : "C:/Downloads/PebbleNote-clips.zip";
        }
        if (cmd === "note_save") {
          if (mock.save === "fail") throw new Error("injected_disk_error");
          if (mock.save === "hold") await new Promise<void>((resolve) => mock.pendingSaves.push(resolve));
          Object.assign(note, { title: args.titleEdited === false ? note.title : args.title, doc: args.doc, contentText: args.contentText, contentMd: args.contentMd, updatedAt: Date.now() });
          const draft = mock.nativeDraft?.draft;
          if (draft && draft.title === args.title && draft.doc === args.doc && draft.text === args.contentText && draft.markdown === args.contentMd && JSON.stringify([...draft.blobs].sort()) === JSON.stringify([...args.blobHashes].sort())) {
            mock.localAfter = draft.at;
            mock.nativeDraft = null;
          }
          if (options.emitNoteSaveEvents) mock.emit("note://changed", { id: note.id });
          return;
        }
        if (cmd === "note_flush_ack") {
          if (mock.holdAcks) await new Promise((_resolve, reject) => mock.pendingAcks.push({ request: args.request, reject }));
          ack.get(args.request)?.(args.success); return;
        }
        if (cmd === "blob_put") {
          if (mock.upload === "fail") throw new Error("injected_image_error");
          if (mock.upload === "hold") await new Promise<void>((resolve) => mock.pendingUploads.push(resolve));
          // Named after the first byte (1 = a, 2 = b), so a test can tell its images apart.
          const hash = String.fromCharCode(96 + args[0]).repeat(64);
          return { hash, url: `http://mmblob.localhost/orig/${hash}` };
        }
        if (cmd === "note_hide" || cmd === "note_delete") {
          // The popup has no editor to flush; the note window answers that in the app.
          if (label === "notepanel-1") { mock.hidden = true; Object.assign(note, cmd === "note_hide" ? { visible: false } : { deletedAt: 1 }); return; }
          const request = ++sequence;
          const completed = new Promise<boolean>((resolve) => ack.set(request, resolve));
          mock.emit("note://flush", { id: 1, request });
          if (!await completed) throw new Error("save_not_confirmed");
          mock.hidden = true;
          return;
        }
        if (cmd === "note_match_neighbor_size") {
          if (mock.matchSize === "fail") throw new Error("injected_match_size_error");
          return mock.matchSize;
        }
        if (cmd === "clip_paste" || cmd === "clip_paste_plain") return true;
        if (cmd === "clip_copy_path") {
          if (mock.copyPath === "fail") throw new Error("injected_copy_path_error");
          return;
        }
        if (cmd === "flyout_hide") { mock.hidden = true; return; }
        if (cmd === "flyout_set_pinned") return args.pinned;
        if (cmd === "capture_set_paused") { mock.emit("capture://paused", { paused: args.paused }); return; }
        return null;
      },
    };
  }, { label, options });
  await page.goto("/");
  if (options.waitForView === false) return;
  if (label === "note-1") {
    await expect(page.locator(".tiptap")).toBeVisible();
    if (options.waitForNoteReady !== false && options.draftRead !== "fail" && !options.holdNoteReads) {
      await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", options.note?.editLocked ? "false" : "true");
    }
  }
  if (label === "notepanel-1") await expect(page.locator("[data-note-panel] h1")).toBeVisible();
  if (label === "tagpanel") await expect(page.locator("[data-tag-panel]")).toBeVisible();
  if (label === "bulkpanel") await expect(page.locator("[data-bulk-panel]")).toBeVisible();
  if (label === "flyout") await expect(page.getByRole("combobox")).toBeVisible();
  if (label === "settings") await expect(page.getByRole("heading", { name: "Display & text", exact: true })).toBeVisible();
  if (label === "welcome") await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}
