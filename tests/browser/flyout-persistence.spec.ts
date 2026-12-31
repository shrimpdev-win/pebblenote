import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

const calls = (page: Page, cmd: string) => page.evaluate(
  (cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd), cmd,
);

async function openHistory(page: Page, pinned = false) {
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#74b"/></svg>',
  }));
  await openApp(page, "flyout", { clips: [
    { id: 1, kind: "text", preview: "Keep this text" },
    { id: 2, kind: "image", preview: "Keep this image", blobHash: "a".repeat(64), width: 200, height: 100 },
  ] });
  await expect(page.getByRole("option")).toHaveCount(2);
  const pin = page.getByRole("button", { name: /^(Always on top|Turn off always on top)$/ });
  await expect(pin).toBeEnabled();
  if (pinned) await pin.click();
  await expect(pin).toHaveAttribute("aria-pressed", String(pinned));
}

for (const pinned of [false, true]) {
  for (const operation of ["clip_paste", "clip_paste_plain", "clip_paste_as_file"]) {
    test(`${pinned ? "pinned" : "unpinned"} history stays open after ${operation} fallback`, async ({ page }) => {
      await openHistory(page, pinned);
      await page.evaluate((operation) => {
        const target = window as any;
        const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
        target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
          const result = await invoke(cmd, args);
          return cmd === operation ? false : result;
        };
      }, operation);
      await page.clock.install();
      if (operation === "clip_paste_as_file") {
        await page.locator("#clip-2").click({ button: "right" });
        await page.getByRole("menuitem", { name: /Paste as file/ }).click();
      } else {
        await page.getByRole("listbox").focus();
        await page.keyboard.press(operation === "clip_paste_plain" ? "Shift+Enter" : "Enter");
      }
      await expect.poll(() => calls(page, operation)).toHaveLength(1);
      await expect(page.getByText(/Press Ctrl\+V there\./)).toBeVisible();
      await page.clock.runFor(5000);
      expect(await calls(page, "flyout_hide")).toHaveLength(0);
      expect(await page.evaluate(() => (window as any).__mock.hidden)).toBe(false);
      await expect(page.getByRole("option")).toHaveCount(2);
    });
  }
}

test("bringing an open history forward preserves its query, selection and preview", async ({ page }) => {
  await openHistory(page);
  await page.getByRole("combobox").fill("Keep this image");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.getByRole("listbox").focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.evaluate(() => (window as any).__mock.emit("flyout://shown", { reset: false }));
  await expect(page.getByRole("combobox")).toHaveValue("Keep this image");
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-activedescendant", "clip-2");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.evaluate(() => (window as any).__mock.emit("flyout://shown", { reset: true }));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("combobox")).toHaveValue("");
  await expect(page.getByRole("option")).toHaveCount(2);
});

test("Escape dismisses preview and query before explicitly closing history", async ({ page }) => {
  await openHistory(page);
  await page.getByRole("combobox").fill("Keep this image");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.getByRole("listbox").focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await calls(page, "flyout_hide")).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("combobox")).toHaveValue("");
  expect(await calls(page, "flyout_hide")).toHaveLength(0);
  await page.keyboard.press("Escape");
  expect(await calls(page, "flyout_hide")).toHaveLength(1);
});

test("closing history explicitly still hides it when pinned", async ({ page }) => {
  await openHistory(page, true);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  expect(await calls(page, "flyout_hide")).toHaveLength(1);
  expect(await page.evaluate(() => (window as any).__mock.hidden)).toBe(true);
});
