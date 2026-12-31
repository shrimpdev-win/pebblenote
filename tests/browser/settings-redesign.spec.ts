import { expect, test, type Page } from "@playwright/test";
import { openAdvancedSettings, openApp } from "./mock";

const SECTIONS = ["Display & text", "Notes", "Clipboard history", "Shortcuts", "Backup & data", "Help & about"];
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true, level: 2 });
const section = (page: Page, name: string) => page.getByRole("navigation").getByRole("button", { name, exact: true });
const search = (page: Page) => page.getByRole("searchbox", { name: "Search settings", exact: true });
const patches = (page: Page) => page.evaluate(() => (window as any).__mock.calls
  .filter((call: any) => call.cmd === "settings_update").map((call: any) => call.args.patch));
/** The line under the sections: a standing hint, replaced by "Saved" for a moment after a save. */
const savedLine = (page: Page) => page.locator('aside [aria-live="polite"]');

async function useLanguage(page: Page, language: string) {
  // Language resolution belongs to Rust; the transport fixture does not calculate it.
  await page.evaluate((language) => {
    const mock = (window as any).__mock;
    Object.assign(mock.settings, { language, resolvedLanguage: language });
    mock.emit("settings://changed", { ...mock.settings });
  }, language);
  await expect(page.locator("html")).toHaveAttribute("lang", language);
}

test("sections use plain names in the approved order and each shows one heading", async ({ page }) => {
  await openApp(page, "settings");
  const buttons = page.locator("nav button");
  await expect(buttons).toHaveText(SECTIONS);
  for (const [index, name] of SECTIONS.entries()) {
    await buttons.nth(index).click();
    await expect(buttons.nth(index)).toHaveAttribute("aria-current", "page");
    await expect(page.locator('nav [aria-current="page"]')).toHaveCount(1);
    await expect(page.locator("main h2")).toHaveText(name);
  }
  await useLanguage(page, "ko");
  await expect(buttons).toHaveText(["화면·글자", "메모", "클립보드 기록", "단축키", "백업·데이터", "사용법·정보"]);
});

test("rows that moved are found in their new section and nowhere else", async ({ page }) => {
  await openApp(page, "settings");
  const titles = page.getByRole("switch", { name: /^Always show note titles/ });
  const clear = page.getByRole("button", { name: "Delete all", exact: true });
  await expect(titles).toHaveCount(0);
  await section(page, "Notes").click();
  await expect(page.getByRole("group", { name: "New note look", exact: true }).getByRole("group", { name: "Default note color", exact: true })).toBeVisible();
  await expect(titles).toBeVisible();
  await section(page, "Backup & data").click();
  await expect(page.getByRole("button", { name: "Back up now", exact: true })).toBeVisible();
  await expect(clear).toHaveCount(0);
  await section(page, "Clipboard history").click();
  // Irreversible actions stand in their own named group, still behind a confirmation.
  const danger = page.getByRole("group", { name: "Actions that can't be undone", exact: true });
  await danger.getByRole("button", { name: "Delete all", exact: true }).click();
  await expect(danger.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__mock.calls.some((call: any) => call.cmd === "clips_clear"))).toBe(false);
  await danger.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(clear).toBeVisible();
});

const historyClips = (n: number) => Array.from({ length: n }, (_, i) => ({ preview: `clip ${i + 1}` }));

test("lowering a history limit asks first, but only when records would be deleted", async ({ page }) => {
  await openApp(page, "settings", { clips: historyClips(150), settings: { retentionDays: 30, maxItems: 1000 } });
  await section(page, "Clipboard history").click();
  const keep = page.getByRole("combobox", { name: "Keep history for", exact: true });
  const max = page.getByRole("combobox", { name: "Maximum items", exact: true });
  const dialog = page.getByRole("alertdialog", { name: "Delete older clips now?", exact: true });

  // Picking from a select focuses it; selectOption alone does not.
  await keep.focus();
  await keep.selectOption("7");
  await expect(dialog).toContainText("more than 7 days ago are deleted right away");
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(keep).toHaveValue("30");
  await expect(keep).toBeFocused();
  expect(await patches(page)).toEqual([]);

  // Raising a limit, or one that already holds every record, saves at once.
  await keep.selectOption("90");
  await expect(keep).toHaveValue("90");
  await max.selectOption("500");
  await expect(max).toHaveValue("500");
  await expect(dialog).toHaveCount(0);

  await max.selectOption("100");
  await expect(dialog).toContainText("Only the latest 100 clips are kept");
  await dialog.getByRole("button", { name: "Change and delete", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(max).toHaveValue("100");
  expect(await patches(page)).toEqual([{ retentionDays: 90 }, { maxItems: 500 }, { maxItems: 100 }]);

  // Unlimited is the highest limit; with no records there is nothing to ask about.
  await openApp(page, "settings", { clips: [], settings: { retentionDays: 0 } });
  await section(page, "Clipboard history").click();
  await keep.selectOption("7");
  await expect(keep).toHaveValue("7");
  await expect(dialog).toHaveCount(0);
});

test("delete-all says how many records go; delete-unpinned says pinned ones stay", async ({ page }) => {
  await openApp(page, "settings", { clips: historyClips(3) });
  await section(page, "Clipboard history").click();
  const dialog = page.getByRole("alertdialog");
  await page.getByRole("button", { name: "Delete all", exact: true }).click();
  await expect(dialog).toContainText("This deletes 3 clips and can't be undone.");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Delete unpinned", exact: true }).click();
  await expect(dialog).toContainText("Pinned clips and notes are kept.");
});

test("advanced folds start closed, count their rows and stay open when the section is shown again", async ({ page }) => {
  await openApp(page, "settings", { settings: { noteBackgrounds: ["a".repeat(64)] } });
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#648dbf"/></svg>',
  }));
  const fold = page.locator('main details[class*="_advanced_"]');
  // Mica is offered only where Windows supports it, so this PC has one advanced row here.
  await expect(fold.locator("summary")).toHaveText("Advanced settings (1)");
  await expect(fold).not.toHaveAttribute("open", "");
  await expect(page.getByText("App icon", { exact: true })).toHaveCount(0);
  await section(page, "Notes").click();
  await expect(fold.locator("summary")).toHaveText("Advanced settings (2)");
  const transparent = page.getByRole("switch", { name: /^Transparent new notes/ });
  await expect(transparent).toHaveCount(0);
  // Position and blur are offered once a default background image exists.
  await page.getByRole("button", { name: "Saved background 1", exact: true }).click();
  await expect(fold.locator("summary")).toHaveText("Advanced settings (4)");
  await openAdvancedSettings(page);
  await expect(transparent).toBeVisible();
  await expect(page.getByRole("group", { name: "Position", exact: true })).toBeVisible();
  await section(page, "Shortcuts").click();
  await expect(fold).toHaveCount(0);
  await section(page, "Notes").click();
  await expect(transparent).toBeVisible();
  await section(page, "Clipboard history").click();
  await expect(fold.locator("summary")).toHaveText("Advanced settings (3)");
  await expect(fold).not.toHaveAttribute("open", "");
});

test("search finds a row by its label or description and clearing returns to the section", async ({ page }) => {
  await openApp(page, "settings");
  await section(page, "Shortcuts").click();
  await search(page).fill("START with");
  await expect(page.locator("main h2")).toHaveText("1 result for “START with”");
  await expect(page.locator('nav [aria-current="page"]')).toHaveCount(0);
  const group = page.getByRole("group", { name: "Display & text", exact: true });
  const startup = group.getByRole("switch", { name: /^Start with Windows/ });
  await expect(startup).toBeVisible();
  // A result is the real control, not a link to it.
  await startup.click();
  await expect(startup).toBeChecked();
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "autostart_set").map((call: any) => call.args.enabled))).toEqual([true]);
  // Text of the description matches too, across sections.
  await search(page).fill("pinned");
  await expect(page.getByRole("group", { name: "Clipboard history", exact: true }).getByRole("combobox", { name: "Keep history for", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  await expect(search(page)).toHaveValue("");
  await expect(search(page)).toBeFocused();
  await expect(heading(page, "Shortcuts")).toBeVisible();
  await expect(section(page, "Shortcuts")).toHaveAttribute("aria-current", "page");
});

test("search shows a row from a closed advanced fold, marked as advanced, and it still saves", async ({ page }) => {
  await openApp(page, "settings");
  await section(page, "Clipboard history").click();
  const display = page.getByRole("combobox", { name: "Tab display", exact: true });
  await expect(display).toHaveCount(0);
  await search(page).fill("tab display");
  await expect(page.locator("main h2")).toHaveText("1 result for “tab display”");
  await expect(display).toBeVisible();
  await expect(page.locator("main").getByText("Advanced", { exact: true })).toBeVisible();
  await display.selectOption("icon");
  await expect.poll(() => patches(page)).toEqual([{ clipboardTabDisplay: "icon" }]);
  // Choosing a section leaves the search; the fold there is still closed.
  await section(page, "Clipboard history").click();
  await expect(search(page)).toHaveValue("");
  await expect(heading(page, "Clipboard history")).toBeVisible();
  await expect(display).toHaveCount(0);
});

test("search with no match explains what to try and Escape returns to the section", async ({ page }) => {
  await openApp(page, "settings");
  await search(page).fill("zzqx");
  await expect(page.locator("main h2")).toHaveText("No settings match “zzqx”");
  await expect(page.getByText("Try another word, such as text, color, backup or shortcut.", { exact: true })).toBeVisible();
  await expect(page.locator("main").getByRole("switch")).toHaveCount(0);
  await search(page).press("Escape");
  await expect(search(page)).toHaveValue("");
  await expect(heading(page, "Display & text")).toBeVisible();
  // Spaces alone are not a search.
  await search(page).fill("   ");
  await expect(heading(page, "Display & text")).toBeVisible();
});

test("search matches the current language, including everyday words that are not in a label", async ({ page }) => {
  await openApp(page, "settings");
  await useLanguage(page, "ko");
  const box = page.getByRole("searchbox", { name: "설정 검색", exact: true });
  await box.fill("백업");
  await expect(page.locator("main h2")).toContainText("‘백업’ 검색 결과");
  await expect(page.getByRole("group", { name: "백업·데이터", exact: true }).getByRole("button", { name: "지금 백업", exact: true })).toBeVisible();
  await box.fill("자석");
  await expect(page.getByRole("switch", { name: /^메모끼리 자석처럼 붙기/ })).toBeVisible();
  // "다크" is how people ask for the brightness setting.
  await box.fill("다크");
  await expect(page.getByRole("combobox", { name: "밝기", exact: true })).toBeVisible();
  await box.fill("없는설정");
  await expect(page.locator("main h2")).toHaveText("‘없는설정’에 맞는 설정이 없습니다");
});

test("the status pill follows capture state and opens the clipboard history section", async ({ page }) => {
  await openApp(page, "settings");
  await search(page).fill("theme");
  const pill = page.locator("aside").getByRole("button", { name: /^(Recording|Paused|Stopped)$/ });
  // The state is written out; a dot or icon repeats it without relying on colour.
  await expect(pill).toHaveText("Recording");
  await expect(pill.locator('[class*="pillDot"]')).toHaveCount(1);
  await pill.click();
  await expect(heading(page, "Clipboard history")).toBeVisible();
  await expect(section(page, "Clipboard history")).toHaveAttribute("aria-current", "page");
  await expect(search(page)).toHaveValue("");
  const capture = page.getByRole("switch", { name: /^Clipboard history/ });
  await capture.click();
  await expect(capture).not.toBeChecked();
  await expect(pill).toHaveText("Paused");
  await expect(pill.locator('svg[data-icon="pause"]')).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "capture_set_paused").map((call: any) => call.args.paused))).toEqual([true]);
  await capture.click();
  await expect(pill).toHaveText("Recording");
  // A capture worker that stopped by itself is not the same as a pause.
  await page.evaluate(() => { const mock = (window as any).__mock; mock.emit("capture://health", { ...mock.health, workerRunning: false }); });
  await expect(pill).toHaveText("Stopped");
  await expect(pill.locator('svg[data-icon="warning"]')).toHaveCount(1);
  await expect(page.getByRole("status")).toContainText("Capture processing has stopped.");
  await section(page, "Notes").click();
  await expect(pill).toHaveText("Stopped");
  await pill.click();
  await expect(heading(page, "Clipboard history")).toBeVisible();
});

test("a successful save is confirmed for a moment and a failed one is not", async ({ page }) => {
  await openApp(page, "settings");
  const hint = page.getByText("Changes save automatically", { exact: true });
  await expect(hint).toBeVisible();
  await expect(savedLine(page)).toHaveText("");
  // The confirmation is announced politely and is not a second status message.
  await expect(page.getByRole("status")).toHaveCount(0);
  await page.getByRole("combobox", { name: "Default font size", exact: true }).selectOption("14");
  await expect(savedLine(page)).toHaveText("Saved");
  await expect(hint).toHaveCount(0);
  await expect.poll(() => patches(page)).toEqual([{ fontSize: 14 }]);
  await expect(savedLine(page)).toHaveText("", { timeout: 4000 });
  await expect(hint).toBeVisible();

  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any = {}) => cmd === "settings_update"
      ? Promise.reject(new Error("injected_settings_write_error")) : invoke(cmd, args);
  });
  await page.getByRole("combobox", { name: "Default font size", exact: true }).selectOption("16");
  await expect(page.getByRole("status")).toContainText("injected_settings_write_error");
  await expect(savedLine(page)).toHaveText("");
  await expect(hint).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Default font size", exact: true })).toHaveValue("14");
});

test("note snapping is on unless turned off and saves exactly that switch", async ({ page }) => {
  await openApp(page, "settings");
  // Settings saved before the switch existed carry no value: snapping stays on.
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    delete mock.settings.noteSnap;
    mock.emit("settings://changed", { ...mock.settings });
  });
  await section(page, "Notes").click();
  const snap = page.getByRole("switch", { name: /^Snap notes together/ });
  await expect(snap).toBeChecked();
  await expect(page.getByText("While on, hold Alt to move freely.", { exact: false })).toBeVisible();
  await snap.focus();
  await page.keyboard.press("Space");
  await expect(snap).not.toBeChecked();
  await expect.poll(() => patches(page)).toEqual([{ noteSnap: false }]);
  expect(await page.evaluate(() => (window as any).__mock.settings.noteSnap)).toBe(false);
  await expect(savedLine(page)).toHaveText("Saved");
  await snap.click();
  await expect(snap).toBeChecked();
  await expect.poll(() => patches(page)).toEqual([{ noteSnap: false }, { noteSnap: true }]);
});

test("Notes offers the note library, and search finds it by what people look for", async ({ page }) => {
  await openApp(page, "settings");
  await section(page, "Notes").click();
  const open = page.getByRole("button", { name: "Open library", exact: true });
  await expect(open).toBeVisible();
  await expect(page.getByText("See every note in one place and reopen hidden notes.", { exact: true })).toBeVisible();
  await open.click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "open_panel").map((call: any) => call.args)))
    .toEqual([{ panel: "library" }]);
  // Opening a window is not a setting: nothing is saved.
  expect(await patches(page)).toEqual([]);
  // People look for their "hidden" notes or a "list", not for the word library.
  await search(page).fill("hidden");
  await expect(open).toBeVisible();
  await useLanguage(page, "ko");
  const box = page.getByRole("searchbox", { name: "설정 검색", exact: true });
  const openKo = page.getByRole("button", { name: "보관함 열기", exact: true });
  await box.fill("숨긴 메모");
  await expect(openKo).toBeVisible();
  await box.fill("목록");
  await expect(openKo).toBeVisible();
});

test("a failed snapping save keeps the switch as stored and allows a retry", async ({ page }) => {
  await openApp(page, "settings");
  await section(page, "Notes").click();
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__failSnap = true;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any = {}) => cmd === "settings_update" && target.__failSnap
      ? Promise.reject(new Error("injected_snap_write_error")) : invoke(cmd, args);
  });
  const snap = page.getByRole("switch", { name: /^Snap notes together/ });
  await snap.click();
  await expect(page.getByRole("status")).toContainText("injected_snap_write_error");
  await expect(snap).toBeChecked();
  expect(await page.evaluate(() => (window as any).__mock.settings.noteSnap)).toBe(true);
  await page.evaluate(() => { (window as any).__failSnap = false; });
  await snap.click();
  await expect(snap).not.toBeChecked();
  expect(await page.evaluate(() => (window as any).__mock.settings.noteSnap)).toBe(false);
});

for (const size of [{ width: 780, height: 600 }, { width: 640, height: 560 }, { width: 448, height: 392 }]) {
  for (const fontSize of [11, 13, 20]) {
    test(`${size.width}x${size.height} at ${fontSize}px keeps the search, status, sections and save line inside the window`, async ({ page }) => {
      await page.setViewportSize(size);
      await openApp(page, "settings", { fontSize });
      await useLanguage(page, "ko");
      const boxes = await page.locator("aside").evaluate((aside) => {
        const zoom = parseFloat(document.documentElement.style.zoom) || 1;
        const parts = [...aside.querySelectorAll<HTMLElement>('input, button, [aria-live="polite"]')];
        return {
          width: innerWidth / zoom, height: innerHeight / zoom,
          asideOverflow: aside.scrollWidth - aside.clientWidth,
          parts: parts.map((part) => {
            const rect = part.getBoundingClientRect();
            return { text: part.getAttribute("aria-label") ?? part.textContent, left: rect.left / zoom, right: rect.right / zoom,
              overflow: part.scrollWidth - part.clientWidth, height: rect.height / zoom };
          }),
        };
      });
      expect(boxes.asideOverflow).toBeLessThanOrEqual(1);
      for (const part of boxes.parts) {
        expect.soft(part.left, `${part.text} left`).toBeGreaterThanOrEqual(-0.5);
        expect.soft(part.right, `${part.text} right`).toBeLessThanOrEqual(boxes.width + 0.5);
        expect.soft(part.overflow, `${part.text} clipped`).toBeLessThanOrEqual(1);
      }
      // Every section stays one click away and the content keeps most of the window.
      await expect(page.locator("nav button")).toHaveCount(6);
      for (const button of await page.locator("nav button").all()) await expect(button).toBeInViewport();
      const main = await page.locator("main").boundingBox();
      expect(main!.height).toBeGreaterThanOrEqual(size.height * 0.5);
      await page.getByRole("searchbox").fill("색");
      await expect(page.locator("main h2")).toContainText("검색 결과");
      const overflow = await page.locator("main").evaluate((element) => element.scrollWidth - element.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
    });
  }
}
