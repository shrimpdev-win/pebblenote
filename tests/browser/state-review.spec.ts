import { expect, test, type Page } from "@playwright/test";
import { noteSettingsButton, openApp } from "./mock";

/** Delays/fails only the IPC boundary; the React state and timers remain real. */
async function pinTransport(page: Page, options: {
  pinned?: boolean; holdRead?: boolean; holdWrite?: boolean; failWrite?: boolean; fallback?: boolean; holdPaste?: boolean;
} = {}) {
  await page.addInitScript((options) => {
    const target = window as any;
    const state = target.__review = {
      pinned: options.pinned ?? false,
      holdRead: options.holdRead ?? false, holdWrite: options.holdWrite ?? false,
      failWrite: options.failWrite ?? false,
      reads: [] as (() => void)[], writes: [] as (() => void)[], pastes: [] as (() => void)[],
    };
    const wrap = (internals: any) => {
      const invoke = internals.invoke.bind(internals);
      internals.invoke = async (cmd: string, args: any = {}) => {
        const result = await invoke(cmd, args);
        if (cmd === "flyout_pinned") {
          const value = state.pinned;
          if (state.holdRead) await new Promise<void>((resolve) => state.reads.push(resolve));
          return value;
        }
        if (cmd === "flyout_set_pinned") {
          if (state.holdWrite) await new Promise<void>((resolve) => state.writes.push(resolve));
          if (state.failWrite) throw new Error("injected_pin_save_error");
          state.pinned = args.pinned;
          return state.pinned;
        }
        if (cmd === "clip_paste" && options.fallback) {
          if (options.holdPaste) await new Promise<void>((resolve) => state.pastes.push(resolve));
          return false;
        }
        return result;
      };
      return internals;
    };
    let internals = target.__TAURI_INTERNALS__;
    if (internals) internals = wrap(internals);
    Object.defineProperty(target, "__TAURI_INTERNALS__", {
      configurable: true, get: () => internals,
      set: (value) => { internals = wrap(value); },
    });
  }, options);
}

const calls = (page: Page, cmd: string) => page.evaluate(
  (cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd), cmd,
);

test("pin waits for persisted state, serializes changes and keeps state after a failed save", async ({ page }) => {
  await pinTransport(page, { pinned: true, holdRead: true, holdWrite: true });
  await openApp(page, "flyout");
  await expect(page.getByRole("button", { name: "Always on top", exact: true })).toBeDisabled();
  await page.evaluate(() => {
    const state = (window as any).__review;
    state.holdRead = false; state.reads.splice(0).forEach((resolve: () => void) => resolve());
  });
  const pin = page.getByRole("button", { name: "Turn off always on top", exact: true });
  await expect(pin).toBeEnabled();
  await pin.click();
  await expect(pin).toBeDisabled();
  await pin.dispatchEvent("click");
  expect(await calls(page, "flyout_set_pinned")).toEqual([{ cmd: "flyout_set_pinned", args: { pinned: false } }]);
  await page.evaluate(() => {
    const state = (window as any).__review;
    state.failWrite = true; state.holdWrite = false;
    state.writes.splice(0).forEach((resolve: () => void) => resolve());
  });
  await expect(pin).toBeEnabled();
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Error: injected_pin_save_error", { exact: true })).toBeVisible();
  await page.evaluate(() => { (window as any).__review.failWrite = false; });
  await pin.click();
  await expect(page.getByRole("button", { name: "Always on top", exact: true })).toHaveAttribute("aria-pressed", "false");
});

for (const latePaste of [false, true]) {
test(`history stays open when paste fallback arrives ${latePaste ? "during" : "before"} the pin save`, async ({ page }) => {
  await pinTransport(page, { fallback: true, holdWrite: true, holdPaste: latePaste });
  await page.clock.install();
  await openApp(page, "flyout");
  await page.getByRole("listbox").focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => calls(page, "clip_paste")).toHaveLength(1);
  await page.getByRole("button", { name: "Always on top", exact: true }).click();
  await expect(page.getByRole("button", { name: "Always on top", exact: true })).toBeDisabled();
  if (latePaste) {
    await page.evaluate(() => (window as any).__review.pastes.splice(0).forEach((resolve: () => void) => resolve()));
  }
  await page.clock.runFor(2700);
  expect(await calls(page, "flyout_hide")).toHaveLength(0);
  await page.evaluate(() => {
    const state = (window as any).__review;
    state.holdWrite = false; state.writes.splice(0).forEach((resolve: () => void) => resolve());
  });
  await expect(page.getByRole("button", { name: "Turn off always on top", exact: true })).toHaveAttribute("aria-pressed", "true");
});
}

test("search starts at once and, while one query runs, only the newest input waits", async ({ page }) => {
  // Paused timers keep the gate's 100 ms wait limit out of this check.
  await page.clock.install();
  await openApp(page, "flyout", { clips: [{ id: 1, preview: "First clip" }, { id: 2, preview: "Second clip" }] });
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.evaluate(() => { const mock = (window as any).__mock; mock.calls.length = 0; mock.holdLists = true; });
  const search = page.getByRole("combobox");
  await search.fill("S");
  // No input delay: the first keystroke is queried immediately (PRD-0.2 B-06).
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingLists.length)).toBe(1);
  for (const text of ["Se", "Sec", "Seco", "Second"]) await search.fill(text);
  // Earlier rows may stay on screen, but they are not options and cannot be pasted.
  await expect(page.getByRole("option")).toHaveCount(0);
  await expect(page.locator("#clip-list [inert]")).toHaveCount(1);
  await search.press("Enter");
  expect(await calls(page, "clip_paste")).toHaveLength(0);
  expect((await calls(page, "clips_list")).map((call) => call.args.query.query)).toEqual(["S"]);
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.holdLists = false;
    mock.pendingLists.splice(0).forEach((request: any) => request.resolve([]));
  });
  await expect(page.getByRole("option")).toHaveCount(1);
  expect((await calls(page, "clips_list")).map((call) => call.args.query.query)).toEqual(["S", "Second"]);
  await search.press("Enter");
  await expect.poll(() => calls(page, "clip_paste")).toHaveLength(1);
});

test("a clipboard event burst performs one list and count refresh", async ({ page }) => {
  await page.clock.install();
  await openApp(page, "flyout");
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.calls.length = 0;
    for (let i = 0; i < 20; i++) mock.emit(i % 2 ? "clip://added" : "clip://updated", { id: i });
  });
  expect(await calls(page, "clips_list")).toHaveLength(0);
  await page.clock.runFor(150);
  await expect.poll(() => calls(page, "clips_list")).toHaveLength(1);
  expect(await calls(page, "clips_stats")).toHaveLength(1);
});

test("library search starts at once and live changes coalesce without exposing stale cards", async ({ page }) => {
  await page.clock.install();
  await openApp(page, "library");
  await expect(page.getByRole("article")).toHaveCount(1);
  // A little ahead of now: under load the page clock can already be past the runner's "now".
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.evaluate(() => { (window as any).__mock.calls.length = 0; });
  const search = page.getByRole("textbox", { name: "Search notes…" });
  for (const value of ["A", "Ac", "Active"]) await search.fill(value);
  // Queried without a timer; the last request is the newest input.
  await expect(page.getByRole("article")).toHaveCount(1);
  const queries = (await calls(page, "notes_page")).map((call) => call.args.query);
  expect(queries.at(-1)).toBe("Active");
  expect(queries.length).toBeLessThanOrEqual(3);
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.calls.length = 0;
    for (let i = 0; i < 20; i++) mock.emit("note://changed", { id: i });
  });
  await page.clock.runFor(150);
  await expect.poll(() => calls(page, "notes_page")).toHaveLength(1);
});

test("double-clicking a card action never pastes the card", async ({ page }) => {
  await openApp(page, "flyout");
  const card = page.getByRole("option").first();
  await card.hover();
  await card.getByRole("button", { name: "Pin (Ctrl+P)", exact: true }).dblclick();
  expect(await calls(page, "clip_paste")).toHaveLength(0);
  expect(await calls(page, "clip_copy")).toHaveLength(0);
  await card.dblclick();
  await expect.poll(() => calls(page, "clip_copy")).toHaveLength(1);
  expect(await calls(page, "clip_paste")).toHaveLength(0);
});

test("the initial document language follows the system locale even without a language change", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "language", { get: () => "ko-KR" }));
  await openApp(page, "flyout", { settings: { language: "system", resolvedLanguage: "ko" } });
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  await expect(page.getByRole("combobox")).toHaveAttribute("aria-label", "클립보드 검색…");
});

test("a late initial settings response cannot revert a newer language selection", async ({ page }) => {
  await openApp(page, "flyout", { holdSettingsReads: true });
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.emit("settings://changed", { ...mock.settings, language: "ko", resolvedLanguage: "ko" });
  });
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  await page.evaluate(() => { (window as any).__mock.releaseSettingsReads(); });
  await expect(page.getByRole("combobox")).toHaveAttribute("aria-label", "클립보드 검색…");
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
});

test("unrelated settings do not repaint note surfaces, while appearance changes still do", async ({ page }) => {
  await openApp(page, "note-1");
  await expect.poll(() => calls(page, "note_surface_ready")).toHaveLength(1);
  await page.evaluate(async () => {
    const mock = (window as any).__mock;
    mock.calls.length = 0;
    for (let i = 0; i < 5; i++) {
      mock.emit("settings://changed", { ...mock.settings, retentionDays: 30, maxItems: 1000 });
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  });
  expect(await calls(page, "note_surface_ready")).toHaveLength(0);
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.emit("settings://changed", { ...mock.settings, mode: "dark" });
  });
  await expect.poll(() => calls(page, "note_surface_ready")).toHaveLength(1);
});

test("note actions report native failures without changing saved pin state or losing editor text", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const failing = (command: string) => page.evaluate((command) => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === command) throw new Error("injected_note_action_error");
      return invoke(cmd, args);
    };
  }, command);

  // The note window: its one action besides hiding is opening the settings popup.
  await openApp(page, "note-1");
  await page.locator(".tiptap").fill("Keep this draft");
  await failing("note_panel_toggle");
  const settings = noteSettingsButton(page);
  await settings.click();
  await expect(page.getByRole("alert")).toContainText("injected_note_action_error");
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  await expect(settings).toBeEnabled();
  await expect(page.locator(".tiptap")).toHaveText("Keep this draft");
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.locator("[data-note-place]")).toHaveCount(0);

  // The popup, where "keep on top" now lives: a failed save leaves the saved choice shown.
  await openApp(page, "notepanel-1", { note: { contentText: "Keep this draft" } });
  await failing("note_patch");
  const placement = page.getByRole("group", { name: "Placement", exact: true });
  const onTop = placement.getByRole("button", { name: "On top", exact: true });
  await onTop.click();
  await expect(page.getByRole("alert")).toContainText("injected_note_action_error");
  await expect(onTop).toHaveAttribute("aria-pressed", "false");
  await expect(placement.getByRole("button", { name: "Normal", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(onTop).toBeEnabled();
  expect(await page.evaluate(() => ({ onTop: (window as any).__mock.note.alwaysOnTop, text: (window as any).__mock.note.contentText }))).toEqual({ onTop: false, text: "Keep this draft" });
  expect(errors).toEqual([]);
});
