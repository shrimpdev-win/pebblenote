import { expect, test } from "@playwright/test";
import { openAdvancedSettings, openApp } from "./mock";

test("tab display is a service setting with a text default and persists both choices", async ({ page }) => {
  await openApp(page, "settings", { settings: { clipboardColors: { background: "#123456" }, retentionDays: 7 } });
  await page.getByRole("button", { name: "Clipboard history", exact: true }).click();
  await openAdvancedSettings(page);
  const display = page.getByRole("combobox", { name: "Tab display", exact: true });
  await expect(display).toHaveValue("text");
  await display.selectOption("icon");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.settings.clipboardTabDisplay)).toBe("icon");
  await page.getByRole("button", { name: "Display & text", exact: true }).click();
  // The fold stays open when the section is shown again.
  await page.getByRole("button", { name: "Clipboard history", exact: true }).click();
  await expect(display).toHaveValue("icon");
  await display.selectOption("text");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.settings.clipboardTabDisplay)).toBe("text");
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "settings_update").map((c: any) => c.args.patch))).toEqual([
    { clipboardTabDisplay: "icon" }, { clipboardTabDisplay: "text" },
  ]);
  expect(await page.evaluate(() => [(window as any).__mock.settings.clipboardColors, (window as any).__mock.settings.retentionDays])).toEqual([{ background: "#123456" }, 7]);
});

test("a failed tab display save leaves the stored choice intact and allows retry", async ({ page }) => {
  await openApp(page, "settings", { settings: { clipboardTabDisplay: "text" } });
  await page.getByRole("button", { name: "Clipboard history", exact: true }).click();
  await openAdvancedSettings(page);
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    let fail = true;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => {
      if (cmd === "settings_update" && args.patch.clipboardTabDisplay && fail) {
        fail = false;
        return Promise.reject(new Error("injected_tab_display_failure"));
      }
      return invoke(cmd, args);
    };
  });
  const display = page.getByRole("combobox", { name: "Tab display", exact: true });
  await display.selectOption("icon");
  await expect(page.getByText("Error: injected_tab_display_failure", { exact: true })).toBeVisible();
  await expect(display).toHaveValue("text");
  expect(await page.evaluate(() => (window as any).__mock.settings.clipboardTabDisplay)).toBe("text");
  await display.selectOption("icon");
  await expect(display).toHaveValue("icon");
});
