import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

test("welcome reports failed native actions in the visible footer and allows retry", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width: 520, height: 480 });
  await openApp(page, "welcome", { fontSize: 20 });
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) =>
      ["open_panel", "plugin:window|close"].includes(cmd)
        ? Promise.reject(new Error("injected_window_error")) : invoke(cmd, args);
  });
  await page.getByRole("button", { name: "Change shortcuts" }).click();
  await expect(page.getByRole("alert")).toContainText("injected_window_error");
  await expect(page.getByRole("alert")).toBeInViewport();
  await page.getByRole("button", { name: "Later", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("injected_window_error");
  await expect(page.getByRole("button", { name: "Start recording" })).toBeEnabled();
  expect(errors).toEqual([]);
});

test("welcome refreshes shortcut guidance when returning from settings", async ({ page }) => {
  await openApp(page, "welcome");
  await expect(page.getByText("paste as plain text", { exact: false })).toBeVisible();
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd === "shortcuts_get"
      ? Promise.resolve([{ action: "flyout", accelerator: "Ctrl+Alt+F9" }]) : invoke(cmd, args);
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.locator("kbd").filter({ hasText: /^F9$/ })).toBeVisible();
  await expect(page.getByText("paste as plain text", { exact: false })).toHaveCount(0);
});

test("settings section navigation reveals the new heading after a long page", async ({ page }) => {
  await page.setViewportSize({ width: 630, height: 448 });
  await openApp(page, "settings");
  await page.locator("nav button").nth(5).click();
  await page.locator("main").evaluate((main) => { main.scrollTop = main.scrollHeight; });
  expect(await page.locator("main").evaluate((main) => main.scrollTop)).toBeGreaterThan(0);
  await page.locator("nav button").nth(1).click();
  await expect(page.locator("main h2")).toBeInViewport();
  await expect.poll(() => page.locator("main").evaluate((main) => main.scrollTop)).toBe(0);
});

test("library rename cancellation returns keyboard focus to its card", async ({ page }) => {
  await openApp(page, "library");
  const card = page.getByRole("article");
  await card.focus();
  const rename = card.getByRole("button", { name: "Rename", exact: true });
  await rename.click();
  await card.getByRole("textbox", { name: "Rename", exact: true }).press("Escape");
  await expect(card).toBeFocused();
  await expect(card.getByRole("button", { name: "Move to trash", exact: true })).toBeVisible();
});

test("library permanent deletion blocks duplicate requests and preserves cancellation on failure", async ({ page }) => {
  await openApp(page, "library", { note: { deletedAt: 1 } });
  await page.locator("aside button").nth(4).click();
  const card = page.getByRole("article");
  await card.focus();
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__purgeRequests = 0;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => {
      if (cmd !== "note_purge") return invoke(cmd, args);
      target.__purgeRequests++;
      return new Promise((_resolve, reject) => {
        target.__failPurge = () => reject(new Error("injected_purge_error"));
      });
    };
  });
  const purge = card.getByRole("button", { name: "Delete permanently", exact: true });
  await purge.click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: "Delete 1 note permanently", exact: true })
    .evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  // Busy: the confirm button (now showing progress) and Cancel both wait for the answer.
  await expect(dialog.getByRole("button").last()).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
  expect(await page.evaluate(() => (window as any).__purgeRequests)).toBe(1);
  await page.evaluate(() => (window as any).__failPurge());
  await expect(page.getByRole("alert")).toContainText("injected_purge_error");
  await expect(dialog).toHaveCount(0);
  await expect(card).toHaveCount(1);
  await expect(purge).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(purge).toBeFocused();
  expect(await page.evaluate(() => (window as any).__purgeRequests)).toBe(1);
});

for (const language of ["ja", "zh-CN", "zh-TW"]) {
  test(`${language} panels remain usable at maximum text size in small windows`, async ({ context }, testInfo) => {
    test.setTimeout(120_000);
    for (const surface of [
      { label: "settings" as const, width: 448, height: 392 },
      { label: "library" as const, width: 630, height: 448 },
      { label: "welcome" as const, width: 520, height: 480 },
    ]) {
      const page = await context.newPage();
      await page.setViewportSize(surface);
      await openApp(page, surface.label, { fontSize: 20, mode: "dark" });
      await page.evaluate((language) => {
        const mock = (window as any).__mock;
        Object.assign(mock.settings, { language, resolvedLanguage: language });
        mock.emit("settings://changed", { ...mock.settings });
      }, language);
      await expect(page.locator("html")).toHaveAttribute("lang", language);
      const layout = await page.locator("main").evaluate((main) => ({
        right: main.getBoundingClientRect().right,
        width: main.clientWidth, contentWidth: main.scrollWidth,
      }));
      expect(layout.right).toBeLessThanOrEqual(surface.width + 1);
      expect(layout.contentWidth).toBeLessThanOrEqual(layout.width + 1);
      if (surface.label === "welcome") {
        for (const button of await page.locator("footer button").all()) await expect(button).toBeInViewport();
      }
      await page.screenshot({ path: testInfo.outputPath(`${surface.label}-${language}.png`) });
      await page.close();
    }
  });
}
