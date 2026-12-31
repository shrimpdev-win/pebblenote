import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

const calls = (page: Page, cmd: string) =>
  page.evaluate((cmd) => (window as any).__mock.calls.filter((call: { cmd: string }) => call.cmd === cmd), cmd);

test("the first run explains history, flags shortcut clashes and starts only on consent (PRD-0.2 C-01/C-02)", async ({ page }) => {
  await openApp(page, "welcome");
  await expect(page.getByRole("heading", { name: "Keep what you copy, stick notes where you work" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "History stays on this PC" })).toBeVisible();
  await expect(page.getByText("without encryption", { exact: false })).toBeVisible();
  await expect(page.getByText("Content copied from password managers", { exact: false })).toBeVisible();
  // Ctrl+Shift+V is the default clipboard shortcut and takes over "paste as plain text".
  await expect(page.getByText("paste as plain text", { exact: false })).toBeVisible();
  const autostart = page.getByRole("checkbox", { name: "Start PebbleNote when I sign in to Windows" });
  await expect(autostart).toBeChecked();
  await autostart.uncheck();
  expect(await calls(page, "onboarding_finish")).toHaveLength(0);
  await page.getByRole("button", { name: "Start recording" }).click();
  await expect.poll(() => calls(page, "onboarding_finish")).toEqual([{ cmd: "onboarding_finish", args: { autostart: false } }]);
});

for (const language of ["ko", "en", "ja", "zh-CN", "zh-TW"]) {
  test(`${language}: the welcome window shows everything without scrolling at its real size`, async ({ page }) => {
    // panels.rs opens it at 660x640. A card cut off by the footer and a hidden autostart
    // choice looked broken right after installing.
    await page.setViewportSize({ width: 660, height: 640 });
    // The shipped defaults (shortcuts.rs): every one of them carries a "takes over" note.
    await openApp(page, "welcome", { settings: { language, resolvedLanguage: language }, shortcuts: [
      { action: "flyout", accelerator: "Ctrl+Shift+V" },
      { action: "newNote", accelerator: "Ctrl+Shift+N" },
      { action: "toggleNotes", accelerator: "Ctrl+Shift+H" },
    ] });
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    const content = page.locator("main > div").first();
    await expect.poll(() => content.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0);
    await expect(page.getByRole("checkbox")).toBeInViewport({ ratio: 1 });
    for (const button of await page.locator("footer button").all()) await expect(button).toBeInViewport({ ratio: 1 });
    const tops = await page.locator("footer button").evaluateAll((buttons) => buttons.map((b) => Math.round(b.getBoundingClientRect().top)));
    expect(new Set(tops).size, "Later and Start share one row").toBe(1);
    // Korean is broken at spaces only; the other languages keep their normal rules.
    expect(await page.locator("main").evaluate((el) => getComputedStyle(el).wordBreak)).toBe(language === "ko" ? "keep-all" : "normal");
  });
}

test("at the largest text the content scrolls and the choices stay in the footer", async ({ page }) => {
  await page.setViewportSize({ width: 660, height: 640 });
  await openApp(page, "welcome", { fontSize: 20, settings: { language: "ko", resolvedLanguage: "ko" } });
  const content = page.locator("main > div").first();
  expect(await content.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
  expect(await page.locator("main").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await expect(page.getByRole("checkbox")).toBeInViewport({ ratio: 1 });
  const tops = await page.locator("footer button").evaluateAll((buttons) => buttons.map((b) => Math.round(b.getBoundingClientRect().top)));
  expect(new Set(tops).size, "Later and Start share one row").toBe(1);
  for (const button of await page.locator("footer button").all()) await expect(button).toBeInViewport({ ratio: 1 });
});

test("changing shortcuts from the welcome screen opens the shortcut settings", async ({ page }) => {
  await openApp(page, "welcome");
  await page.getByRole("button", { name: "Change shortcuts" }).click();
  await expect.poll(() => calls(page, "open_panel")).toEqual([{ cmd: "open_panel", args: { panel: "settings" } }]);
  expect(await page.evaluate(() => localStorage.getItem("pn.settings.section"))).toBe("shortcuts");
});
