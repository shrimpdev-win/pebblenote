import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openAdvancedSettings, openApp } from "./mock";

const advancedFold = 'main details[class*="_advanced_"]';

async function geometry(page: Page, selector: string) {
  return page.locator(selector).evaluateAll((elements) => elements.map((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      text: element.getAttribute("aria-label") ?? element.textContent?.slice(0, 100),
      x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom,
      width: rect.width, height: rect.height,
      clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
      clientHeight: element.clientHeight, scrollHeight: element.scrollHeight,
      contentHeight: element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
      lineHeight: parseFloat(style.lineHeight),
    };
  }));
}

test("minimum settings window keeps every section horizontally usable at maximum text size", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 448, height: 392 });
  await openApp(page, "settings", { fontSize: 20 });
  const observations = [];
  const sections = page.locator("nav button");
  for (let index = 0; index < await sections.count(); index++) {
    await sections.nth(index).click();
    // Rows in the advanced fold must fit as well.
    if (await page.locator(advancedFold).count()) await openAdvancedSettings(page);
    const layout = await geometry(page, "main");
    observations.push({ section: await sections.nth(index).textContent(), layout });
    expect.soft(layout[0].scrollWidth).toBeLessThanOrEqual(layout[0].clientWidth + 1);
    expect.soft(layout[0].right).toBeLessThanOrEqual(448.5);
  }
  await writeFile(testInfo.outputPath("settings-layout.json"), JSON.stringify(observations, null, 2));
  await page.screenshot({ path: testInfo.outputPath("settings-small.png") });
});

test("minimum library window keeps search, sorting and cards within the window at maximum text size", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 630, height: 448 });
  await openApp(page, "library", { fontSize: 20 });
  await expect(page.getByRole("article")).toHaveCount(1);
  const controls = await geometry(page, "header input, header select, article");
  const grid = await geometry(page, "article >> ..");
  await writeFile(testInfo.outputPath("library-layout.json"), JSON.stringify({ controls, grid }, null, 2));
  await page.screenshot({ path: testInfo.outputPath("library-small.png") });
  for (const control of controls) {
    expect.soft(control.x).toBeGreaterThanOrEqual(0);
    expect.soft(control.right).toBeLessThanOrEqual(630.5);
  }
  expect(grid[0].scrollWidth).toBeLessThanOrEqual(grid[0].clientWidth + 1);
});

test("flyout maximum text size keeps header controls and the complete image menu reachable", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 396, height: 616 });
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#36bd74"/></svg>',
  }));
  await openApp(page, "flyout", { fontSize: 20, clips: [
    { id: 42, kind: "image", blobHash: "a".repeat(64), preview: "Screenshot", width: 200, height: 100 },
  ] });
  const header = await geometry(page, "header input, header button");
  await page.getByRole("listbox").focus();
  await page.keyboard.press("Shift+F10");
  const menu = await geometry(page, '[role="menu"]');
  await writeFile(testInfo.outputPath("flyout-layout.json"), JSON.stringify({ header, menu }, null, 2));
  await page.screenshot({ path: testInfo.outputPath("flyout-small.png") });
  for (const control of header) {
    expect.soft(control.x).toBeGreaterThanOrEqual(0);
    expect.soft(control.right).toBeLessThanOrEqual(396.5);
  }
  expect.soft(menu[0].x).toBeGreaterThanOrEqual(0);
  expect.soft(menu[0].right).toBeLessThanOrEqual(396.5);
  expect.soft(menu[0].bottom).toBeLessThanOrEqual(616.5);
  await page.keyboard.press("End");
  await expect(page.getByRole("menuitem").last()).toBeInViewport();
  await page.getByRole("menu").hover();
  await page.mouse.wheel(0, 150);
  await expect(page.getByRole("menu")).toBeVisible();
});

// The note's in-window menu is gone: its settings open in a popup window beside the note, so
// the minimum note only has to keep the lock and these two bar buttons reachable (the popup's own layout
// is covered in note-panel.spec).
for (const language of ["en", "ko"]) {
  test(`minimum note keeps its Settings and Hide buttons within the paper at maximum text size (${language})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 200, height: 160 });
    await openApp(page, "note-1", {
      fontSize: 20, settings: { language, resolvedLanguage: language },
      note: { title: "A very long note title 제목이 아주 긴 메모", alwaysOnTop: true },
    });
    const bar = "[data-note-surface] > [data-tauri-drag-region]";
    // The library button is not drawn at this size (it stays in the Settings popup).
    const shown = `${bar} button:visible`;
    const layout = await geometry(page, shown);
    const [strip] = await geometry(page, bar);
    await writeFile(testInfo.outputPath("note-layout.json"), JSON.stringify({ strip, layout }, null, 2));
    await page.screenshot({ path: testInfo.outputPath("note-small.png") });
    expect(layout).toHaveLength(3);
    expect.soft(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth + 1);
    const target = 24 * 20 / 13;
    for (const button of layout) {
      expect.soft(button.x, button.text!).toBeGreaterThanOrEqual(0);
      expect.soft(button.right, button.text!).toBeLessThanOrEqual(200.5);
      expect.soft(button.bottom, button.text!).toBeLessThanOrEqual(160.5);
      expect.soft(button.width, button.text!).toBeGreaterThanOrEqual(target - 0.1);
      expect.soft(button.height, button.text!).toBeGreaterThanOrEqual(target - 0.1);
    }
    for (const at of [1, 2]) expect.soft(layout[at - 1].right).toBeLessThanOrEqual(layout[at].x + 0.1);
    // Settings and Hide are operable where they are drawn (the lock has its own spec).
    const buttons = page.locator(shown);
    await buttons.nth(1).click();
    await expect(buttons.nth(1)).toHaveAttribute("aria-expanded", "true");
    expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_panel_toggle").map((call: any) => call.args))).toEqual([{ id: 1, open: true }]);
    await buttons.last().click();
    await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_hide").length)).toBe(1);
  });
}

test("minimum note preserves editing space and fits the font popup inside the note", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 200, height: 160 });
  await openApp(page, "note-1", { fontSize: 20 });
  const body = await geometry(page, ".tiptap >> ..");
  await page.locator(".tiptap").focus();
  await page.getByRole("button", { name: /^Font size/ }).click();
  const popup = await geometry(page, "#note-toolbar-size");
  await writeFile(testInfo.outputPath("note-toolbar.json"), JSON.stringify({ body, popup }, null, 2));
  await page.screenshot({ path: testInfo.outputPath("note-toolbar.png") });
  expect.soft(body[0].contentHeight).toBeGreaterThanOrEqual(body[0].lineHeight);
  expect.soft(popup[0].y).toBeGreaterThanOrEqual(0);
  expect.soft(popup[0].x).toBeGreaterThanOrEqual(0);
  expect.soft(popup[0].right).toBeLessThanOrEqual(200.5);
});

test("library keeps a failed rename for retry and exposes keyboard dismissal and filter state", async ({ page }) => {
  await openApp(page, "library");
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__auditRenameFail = true;
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any = {}) => {
      if (cmd === "note_patch" && target.__auditRenameFail) {
        await new Promise<void>((resolve) => { target.__releaseRename = resolve; });
        throw new Error("injected_rename_failure");
      }
      return invoke(cmd, args);
    };
  });
  const card = page.getByRole("article");
  await card.focus();
  await card.getByRole("button", { name: "Rename", exact: true }).click();
  const title = card.getByRole("textbox", { name: "Rename", exact: true });
  await title.fill("Keep this attempted title");
  await title.press("Enter");
  await expect(title).toBeDisabled();
  const rename = card.getByRole("button", { name: "Rename", exact: true });
  await expect(rename).toBeDisabled();
  await rename.dispatchEvent("click");
  await expect(title).toHaveValue("Keep this attempted title");
  await page.evaluate(() => (window as any).__releaseRename());
  await expect(page.getByRole("alert")).toContainText("injected_rename_failure");
  await expect(title).toHaveValue("Keep this attempted title");
  await expect(title).toBeEnabled();
  const dismiss = page.getByRole("button", { name: "Dismiss", exact: true });
  await dismiss.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.evaluate(() => { (window as any).__auditRenameFail = false; });
  await title.press("Enter");
  await expect(title).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.title)).toBe("Keep this attempted title");
  await page.locator("aside button").nth(2).click();
  await expect(page.locator("aside button[aria-current='page']")).toHaveCount(1);
  await expect(page.locator("aside button").nth(2)).toHaveAttribute("aria-current", "page");
});

/** Permanent deletions that reached the mocked backend. */
const purgeCalls = (page: Page) => page.evaluate(() => {
  // openApp installs `__mock` on the window; it has no declared type.
  const { __mock: mock } = window as unknown as { __mock: { calls: { cmd: string }[] } };
  return mock.calls.filter((call) => call.cmd === "note_purge");
});

test("library permanent deletion can be cancelled without an IPC mutation", async ({ page }) => {
  await openApp(page, "library");
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any = {}) => {
      const result = await invoke(cmd, args);
      return cmd === "notes_page" ? { ...result, items: result.items.map((note: any) => ({ ...note, deletedAt: 1 })) } : result;
    };
  });
  await page.locator("aside button").nth(4).click();
  const card = page.getByRole("article");
  await card.focus();
  const purge = card.getByRole("button", { name: "Delete permanently", exact: true });
  await purge.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Permanently delete 1 note?");
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(purge).toBeFocused();
  expect(await purgeCalls(page)).toEqual([]);
});

test("library double-click on permanent delete never deletes", async ({ page }) => {
  await openApp(page, "library", { note: { deletedAt: 1 } });
  await page.locator("aside button").nth(4).click();
  const card = page.getByRole("article");
  await card.focus();
  await card.getByRole("button", { name: "Delete permanently", exact: true }).dblclick();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  // Wherever the confirm button lands, the second click of a double click must not press it.
  const box = (await dialog.getByRole("button", { name: "Delete 1 note permanently", exact: true }).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await expect(dialog).toBeVisible();
  await expect(card).toHaveCount(1);
  expect(await purgeCalls(page)).toEqual([]);
});

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
  test(`${theme} layout audit covers both language and color preferences at maximum text size`, async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const observations = [];
    for (const mode of ["light", "dark"] as const) {
      for (const language of ["en", "ko"]) {
        for (const surface of [
          { label: "settings" as const, width: 448, height: 392 },
          { label: "library" as const, width: 630, height: 448 },
          { label: "flyout" as const, width: 396, height: 616 },
          { label: "note-1" as const, width: 200, height: 160 },
        ]) {
          const view = await page.context().newPage();
          await view.setViewportSize(surface);
          await view.emulateMedia({ colorScheme: mode });
          await openApp(view, surface.label, {
            theme, mode, fontSize: 20,
            note: { title: "A very long note title 제목이 아주 긴 메모".repeat(4) },
            clips: [{ id: 1, preview: "VeryLongUnbrokenText".repeat(40), sourceExe: "LongApplicationName".repeat(20) }],
            settings: { excludedApps: ["LongApplicationName".repeat(20) + ".exe"] },
          });
          await view.evaluate((language) => {
            const mock = (window as any).__mock;
            Object.assign(mock.settings, { language, resolvedLanguage: language });
            mock.emit("settings://changed", { ...mock.settings });
          }, language);
          await view.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
          if (surface.label === "settings") {
            for (let index = 0; index < 6; index++) {
              await view.locator("nav button").nth(index).click();
              if (await view.locator(advancedFold).count()) await openAdvancedSettings(view);
              const [main] = await geometry(view, "main");
              observations.push({ surface: surface.label, mode, language, section: index, main });
              expect.soft(main.scrollWidth, `${mode}/${language}/settings/${index}`).toBeLessThanOrEqual(main.clientWidth + 1);
            }
          } else {
            const selector = surface.label === "library" ? "header input, header select, article"
              : surface.label === "flyout" ? "header input, header button, [role='listbox']"
              : "[data-note-surface], .tiptap";
            const layout = await geometry(view, selector);
            observations.push({ surface: surface.label, mode, language, layout });
            for (const box of layout) {
              expect.soft(box.x, `${mode}/${language}/${surface.label}`).toBeGreaterThanOrEqual(-0.5);
              expect.soft(box.right, `${mode}/${language}/${surface.label}`).toBeLessThanOrEqual(surface.width + 0.5);
            }
          }
          if (mode === "dark" && language === "ko") await view.screenshot({ path: testInfo.outputPath(`${surface.label}-ko.png`) });
          await view.close();
        }
      }
    }
    await writeFile(testInfo.outputPath("theme-matrix.json"), JSON.stringify(observations, null, 2));
  });
}

test("settings retain an excluded app after a failed save and clear it only after retry succeeds", async ({ page }) => {
  await openApp(page, "settings");
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__auditFailSaving = true;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any = {}) => {
      if (cmd === "set_app_exclusion" && target.__auditFailSaving) return Promise.reject(new Error("injected_settings_write_error"));
      return invoke(cmd, args);
    };
  });
  await page.locator("nav button").nth(2).click();
  const input = page.getByRole("textbox", { name: "Excluded apps", exact: true });
  await input.fill("KeepMyExcludedApp");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "injected_settings_write_error" })).toBeVisible();
  await expect(input).toHaveValue("KeepMyExcludedApp");
  expect(await page.evaluate(() => (window as any).__mock.settings.excludedApps)).toEqual([]);
  await page.evaluate(() => { (window as any).__auditFailSaving = false; });
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(input).toHaveValue("");
  expect(await page.evaluate(() => (window as any).__mock.settings.excludedApps)).toEqual(["KeepMyExcludedApp.exe"]);
});

test("settings report a folder-open failure without an unhandled rejection", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openApp(page, "settings");
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any = {}) => cmd === "data_open_folder"
      ? Promise.reject(new Error("injected_folder_error")) : invoke(cmd, args);
  });
  await page.locator("nav button").nth(4).click();
  await page.getByRole("button", { name: "Open folder", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("injected_folder_error");
  expect(errors).toEqual([]);
});

test("settings close the confirmation after a failed deletion and prevent duplicate pending deletion requests", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openApp(page, "settings");
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__auditClearCalls = [];
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any = {}) => {
      if (cmd !== "clips_clear") return invoke(cmd, args);
      target.__auditClearCalls.push(args);
      return new Promise((_resolve, reject) => {
        target.__auditRejectClear = () => reject(new Error("injected_delete_error"));
      });
    };
  });
  // Clearing history sits in the danger group of the clipboard history section.
  await page.locator("nav button").nth(2).click();
  await page.getByRole("button", { name: "Delete all", exact: true }).click();
  // Its label reads "Loading…" while the deletion is pending.
  const confirm = page.getByRole("alertdialog").getByRole("button").last();
  await expect(confirm).toHaveText("Delete");
  await confirm.evaluate((element: HTMLButtonElement) => { element.click(); element.click(); });
  await expect(confirm).toBeDisabled();
  expect(await page.evaluate(() => (window as any).__auditClearCalls)).toEqual([{ includePinned: true }]);
  await page.evaluate(() => (window as any).__auditRejectClear());
  await expect(page.getByRole("status")).toContainText("injected_delete_error");
  // The dialog closes so the error behind it can be read, and focus returns to its opener.
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Delete all", exact: true })).toBeFocused();
  expect(errors).toEqual([]);
});

test("flyout title stays on one line at maximum text size in Korean and English for every theme", async ({ page }, testInfo) => {
  const observations = [];
  for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
    for (const language of ["en", "ko"]) {
      const view = await page.context().newPage();
      await view.setViewportSize({ width: 396, height: 616 });
      await openApp(view, "flyout", { theme, fontSize: 20, settings: { language, resolvedLanguage: language } });
      await expect(view.locator("html")).toHaveAttribute("lang", language);
      const title = await view.locator("header > div").first().evaluate((element) => {
        const node = element.querySelector(":scope > span")?.firstChild
          ?? [...element.childNodes].find((child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim())!;
        const range = document.createRange();
        range.selectNodeContents(node);
        return { text: node.textContent, lines: range.getClientRects().length };
      });
      observations.push({ theme, language, title });
      expect(title.text?.trim()).toBe(language === "ko" ? "클립보드" : "Clipboard");
      expect(title.lines).toBe(1);
      if (language === "ko") await view.screenshot({ path: testInfo.outputPath(`${theme}-title-ko.png`) });
      await view.close();
    }
  }
  await writeFile(testInfo.outputPath("flyout-title.json"), JSON.stringify(observations, null, 2));
});
