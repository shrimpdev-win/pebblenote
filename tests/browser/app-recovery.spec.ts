import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

test("a failed window module leaves a keyboard-accessible recovery action and reloads successfully", async ({ page }) => {
  const module = /\/src\/library\/Library\.tsx(?:\?.*)?$/;
  await page.route(module, (route) => route.abort());
  await openApp(page, "library");
  await expect(page.getByRole("alert")).toContainText("This window could not be displayed.");
  const reload = page.getByRole("button", { name: "Reload window", exact: true });
  await expect(reload).toBeFocused();
  await expect(page.getByRole("alert")).toContainText("may not have been saved");
  await page.unroute(module);
  await reload.press("Enter");
  await expect(page.getByRole("button", { name: "New note", exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("render failure recovery fits the smallest note and follows the selected language", async ({ page }) => {
  await page.setViewportSize({ width: 200, height: 160 });
  await page.route(/\/src\/note\/Note\.tsx(?:\?.*)?$/, (route) => route.fulfill({
    contentType: "text/javascript", body: 'export default function Note() { throw new Error("injected render failure"); }',
  }));
  await openApp(page, "note-1", { waitForView: false, settings: { language: "ko", resolvedLanguage: "ko" } });
  const reload = page.getByRole("button", { name: "화면 다시 불러오기", exact: true });
  await expect(reload).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("화면을 표시하지 못했습니다.");
  await reload.scrollIntoViewIfNeeded();
  await expect(reload).toBeInViewport();
  expect(await page.locator("main").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_surface_ready").length)).toBeGreaterThan(0);
  await page.evaluate(() => (window as any).__mock.emit("note://flush", { id: 1, request: 73 }));
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_flush_ack").map((call: any) => call.args)))
    .toEqual([{ id: 1, request: 73, success: false }]);
});

test("render failure recovery retries note_surface_ready past 3 transient failures", async ({ page }) => {
  await page.clock.install();
  await page.route(/\/src\/note\/Note\.tsx(?:\?.*)?$/, (route) => route.fulfill({
    contentType: "text/javascript", body: 'export default function Note() { throw new Error("injected render failure"); }',
  }));
  await openApp(page, "note-1", { waitForView: false, failSurfaceTimes: 5 });
  await expect(page.getByRole("button", { name: "Reload window", exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.surfaces.length)).toBeGreaterThanOrEqual(1);
  for (const delay of [100, 250, 500, 1000, 1500, 2000]) {
    await page.clock.runFor(delay);
  }
  await expect.poll(() => page.evaluate(() => (window as any).__mock.appliedSurfaces.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).__mock.surfaces.length)).toBeGreaterThanOrEqual(6);
});
