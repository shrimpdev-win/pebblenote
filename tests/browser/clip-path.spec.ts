import { test, expect, type Page } from "@playwright/test";
import { openApp } from "./mock";

const imageClips = [
  { id: 7, kind: "image", preview: "First image", blobHash: "a".repeat(64), width: 1, height: 1 },
  { id: 42, kind: "image", preview: "Selected image", blobHash: "b".repeat(64), width: 1, height: 1 },
];
const copiedNotice = "Image path copied · press Ctrl+V to paste the path";

async function imageRoutes(page: Page) {
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
    contentType: "image/png",
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jULsAAAAASUVORK5CYII=", "base64"),
  }));
}

async function expectFlyoutRetained(page: Page) {
  await expect(page.getByRole("combobox")).toBeVisible();
  expect(await page.evaluate(() => (window as any).__mock.hidden)).toBe(false);
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) =>
    ["clip_copy", "clip_paste", "clip_paste_plain", "clip_paste_as_file", "flyout_hide"].includes(call.cmd),
  ))).toEqual([]);
}

test("copy path keyboard action targets the selected image and keeps the flyout open", async ({ page }, testInfo) => {
  await imageRoutes(page);
  await openApp(page, "flyout", { clips: imageClips });
  await expect(page.getByRole("option")).toHaveCount(2);
  const search = page.getByRole("combobox");
  await search.press("ArrowDown");
  await expect(search).toHaveAttribute("aria-activedescendant", "clip-42");
  await search.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: /^Paste\s+Enter$/ })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: /^Copy\s+Ctrl\+C$/ })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  // Image clips list the OCR copy right after Copy (PRD-0.2 G-01).
  await expect(page.getByRole("menuitem", { name: "Copy text in image", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "Copy path", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls
    .filter((call: any) => call.cmd === "clip_copy_path").map((call: any) => call.args))).toEqual([{ id: 42 }]);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText(copiedNotice);
  await expectFlyoutRetained(page);
  await page.screenshot({ path: testInfo.outputPath("copy-path-success.png") });
  await expect(page.getByRole("status")).toHaveCount(0);
  await expectFlyoutRetained(page);
});

test("copy path is absent for text, missing image data, and file clips", async ({ page }) => {
  await imageRoutes(page);
  await openApp(page, "flyout", { clips: [
    { id: 11, kind: "text", preview: "Text content", blobHash: "a".repeat(64) },
    { id: 22, kind: "image", preview: "Image without saved data", blobHash: null },
    { id: 33, kind: "files", preview: "example.txt", blobHash: "b".repeat(64) },
  ] });
  await expect(page.getByRole("option")).toHaveCount(3);
  for (const id of [11, 22, 33]) {
    await page.locator(`#clip-${id}`).click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Copy path", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
  }
  expect(await page.evaluate(() => (window as any).__mock.calls.some((call: any) => call.cmd === "clip_copy_path"))).toBe(false);
});

test("copy path reports a native error without hiding the flyout and allows retry", async ({ page }) => {
  await imageRoutes(page);
  await openApp(page, "flyout", { clips: imageClips });
  await expect(page.getByRole("option")).toHaveCount(2);
  await expect(page.locator("#clip-7")).toHaveAttribute("aria-selected", "true");
  await page.evaluate(() => { (window as any).__mock.copyPath = "fail"; });
  await page.locator("#clip-42").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy path", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Could not copy the image path:");
  await expect(page.getByRole("status")).toContainText("injected_copy_path_error");
  await expect(page.getByRole("status")).not.toHaveText(copiedNotice);
  await expectFlyoutRetained(page);
  await page.evaluate(() => { (window as any).__mock.copyPath = "ok"; });
  await page.locator("#clip-42").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy path", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText(copiedNotice);
  expect(await page.evaluate(() => (window as any).__mock.calls
    .filter((call: any) => call.cmd === "clip_copy_path").map((call: any) => call.args))).toEqual([{ id: 42 }, { id: 42 }]);
  await expectFlyoutRetained(page);
});
