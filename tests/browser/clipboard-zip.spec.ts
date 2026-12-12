import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

const clips = [
  { id: 11, kind: "text", preview: "Full text" },
  { id: 22, kind: "image", preview: "Image", blobHash: "a".repeat(64) },
  { id: 33, kind: "files", preview: "C:/Documents/report.txt" },
  { id: 44, kind: "link", preview: "https://example.test/" },
];
const calls = (page: Page, cmd: string) => page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd).map((call: any) => call.args), cmd);

test("ZIP downloads the exact mixed selection in display order and retains it", async ({ page }) => {
  await openApp(page, "flyout", { clips });
  await page.getByRole("button", { name: "Select multiple", exact: true }).click();
  const download = page.getByRole("button", { name: "Download selected as ZIP", exact: true });
  await expect(download).toBeDisabled();
  await page.locator("#clip-33").click();
  await page.locator("#clip-11").click();
  await page.locator("#clip-22").click();
  await download.click();
  await expect(page.getByRole("status").filter({ hasText: "Saved 3 selected clips as ZIP" })).toContainText("C:/Downloads/PebbleNote-clips.zip");
  expect(await calls(page, "clips_save_zip")).toEqual([{ ids: [11, 22, 33] }]);
  await expect(page.getByRole("option", { selected: true })).toHaveCount(3);
  expect(await calls(page, "clip_delete")).toEqual([]);
  expect(await calls(page, "clip_save_file")).toEqual([]);
});

for (const outcome of ["cancel", "fail"]) {
  test(`ZIP ${outcome} preserves the selection and permits retry`, async ({ page }) => {
    await openApp(page, "flyout", { clips });
    await page.locator("#clip-11").click({ modifiers: ["Control"] });
    await page.locator("#clip-33").click({ modifiers: ["Shift"] });
    await page.evaluate((outcome) => { (window as any).__mock.saveZip = outcome; }, outcome);
    const download = page.getByRole("button", { name: "Download selected as ZIP", exact: true });
    await download.click();
    await expect(download).toBeEnabled();
    await expect(page.getByRole("option", { selected: true })).toHaveCount(3);
    await expect(page.getByRole("status").filter({ hasText: "Saved 3 selected clips as ZIP" })).toHaveCount(0);
    if (outcome === "fail") await expect(page.getByRole("status").filter({ hasText: "injected_zip_write_error" })).toBeVisible();
    await page.evaluate(() => { (window as any).__mock.saveZip = "ok"; });
    await page.getByRole("listbox").focus();
    await page.keyboard.press("Control+s");
    await expect(page.getByRole("status").filter({ hasText: "Saved 3 selected clips as ZIP" })).toBeVisible();
    expect(await calls(page, "clips_save_zip")).toEqual([{ ids: [11, 22, 33] }, { ids: [11, 22, 33] }]);
  });
}

test("ZIP in progress disables batch actions and blocks duplicate keyboard saves", async ({ page }) => {
  await openApp(page, "flyout", { clips });
  await page.getByRole("listbox").focus();
  await page.keyboard.press("Control+a");
  await page.evaluate(() => { (window as any).__mock.saveZip = "hold"; });
  await page.keyboard.press("Control+s");
  const download = page.getByRole("button", { name: "Download selected as ZIP", exact: true });
  await expect(download).toBeDisabled();
  await expect(page.getByRole("button", { name: "Delete selected", exact: true })).toBeDisabled();
  await page.keyboard.press("Control+s");
  expect(await calls(page, "clips_save_zip")).toHaveLength(1);
  await page.evaluate(() => { const mock = (window as any).__mock; mock.saveZip = "ok"; mock.pendingZip.splice(0).forEach((resolve: () => void) => resolve()); });
  await expect(download).toBeEnabled();
  await expect(page.getByRole("option", { selected: true })).toHaveCount(4);
});
