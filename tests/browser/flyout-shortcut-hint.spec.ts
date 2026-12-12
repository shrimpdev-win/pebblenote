import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

test("the empty-history hint reads the current shortcut on focus and hides an unreadable shortcut", async ({ page }) => {
  await openApp(page, "flyout", { clips: [] });
  const list = page.getByRole("listbox");
  await expect(list).toContainText("Ctrl+Shift+V");
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    target.__shortcutHintFails = false;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => {
      if (cmd !== "shortcuts_get") return invoke(cmd, args);
      return target.__shortcutHintFails
        ? Promise.reject(new Error("injected_shortcut_read_failure"))
        : Promise.resolve([{ action: "flyout", accelerator: "Alt+Shift+V" }]);
    };
    window.dispatchEvent(new Event("focus"));
  });
  await expect(list).toContainText("Alt+Shift+V");
  await expect(list).not.toContainText("Ctrl+Shift+V");
  await page.evaluate(() => {
    (window as any).__shortcutHintFails = true;
    window.dispatchEvent(new Event("focus"));
  });
  await expect(list).not.toContainText("Alt+Shift+V");
  await expect(list).toContainText("No history yet.");
});

test("obsolete shortcut reads and failures cannot overwrite the most recent focus refresh", async ({ page }) => {
  await openApp(page, "flyout", { clips: [] });
  const list = page.getByRole("listbox");
  await expect(list).toContainText("Ctrl+Shift+V");
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    target.__shortcutReads = [];
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd !== "shortcuts_get"
      ? invoke(cmd, args)
      : new Promise((resolve, reject) => target.__shortcutReads.push({ resolve, reject }));
  });
  for (const staleFailure of [false, true]) {
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    await expect.poll(() => page.evaluate(() => (window as any).__shortcutReads.length)).toBe(2);
    await page.evaluate(() => (window as any).__shortcutReads[1].resolve([{ action: "flyout", accelerator: "Alt+Shift+V" }]));
    await expect(list).toContainText("Alt+Shift+V");
    await page.evaluate(async (staleFailure) => {
      const pending = (window as any).__shortcutReads.splice(0);
      if (staleFailure) pending[0].reject(new Error("obsolete_shortcut_read_failure"));
      else pending[0].resolve([{ action: "flyout", accelerator: "Ctrl+Shift+V" }]);
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, staleFailure);
    await expect(list).toContainText("Alt+Shift+V");
    await expect(list).not.toContainText("Ctrl+Shift+V");
  }
});
