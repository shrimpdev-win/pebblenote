import { expect, test, type Locator, type Page } from "@playwright/test";
import type { StorageUsage } from "../../src/lib/api";
import { openAdvancedSettings, openApp } from "./mock";

const categories = ["database", "originals", "thumbnails", "previews", "backups", "drafts", "logs", "other"] as const;
const labels = ["Database", "Original images", "Thumbnails", "Preview images", "Backups", "Recovery drafts", "Logs", "Other"];
const measuredAtMs = Date.UTC(2026, 9, 21);
function usage(patch: Partial<StorageUsage> = {}): StorageUsage {
  return {
    root: "Synthetic storage fixture", measuredAtMs, durationMs: 12, totalBytes: "36864", fileCount: 36,
    complete: true, failed: 0, skipped: 0, limitReached: false, excludedWebViewData: true,
    categories: categories.map((category, index) => ({ category, bytes: String((index + 1) * 1024), files: index + 1, failed: 0, skipped: 0, complete: true })),
    ...patch,
  };
}
const region = (page: Page) => page.getByRole("region", { name: "Storage usage", exact: true });
const dataTab = (page: Page) => page.getByRole("button", { name: "Backup & data", exact: true });
const generalTab = (page: Page) => page.getByRole("button", { name: "Display & text", exact: true });
// Storage usage is an advanced row of the section; it is mounted when that fold opens.
async function openData(page: Page) {
  await dataTab(page).click();
  await openAdvancedSettings(page);
}
const amount = (section: Locator, label: string) => section.getByText(label, { exact: true }).locator("..").locator("dd");
const count = (page: Page) => page.evaluate(() => (window as any).__storageTest.calls);

async function prepare(page: Page, initial = usage(), options: Parameters<typeof openApp>[2] = {}) {
  await openApp(page, "settings", options);
  await page.evaluate((result) => {
    const target = window as any, original = target.__TAURI_INTERNALS__.invoke;
    const state = target.__storageTest = { result, mode: "ok", calls: 0, pending: [] as (() => void)[] };
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any = {}) => {
      if (cmd !== "data_storage_usage") return original(cmd, args);
      target.__mock.calls.push({ cmd, args });
      state.calls++;
      if (state.mode === "hold") await new Promise<void>((resolve) => state.pending.push(resolve));
      if (state.mode === "fail") throw new Error("injected_storage_failure");
      return structuredClone(state.result);
    };
  }, initial);
}
async function configure(page: Page, patch: { mode?: "ok" | "hold" | "fail"; result?: StorageUsage }) {
  await page.evaluate((patch) => Object.assign((window as any).__storageTest, patch), patch);
}
async function release(page: Page) {
  await page.evaluate(() => (window as any).__storageTest.pending.splice(0).forEach((resolve: () => void) => resolve()));
}
async function pending(page: Page) {
  await expect.poll(() => page.evaluate(() => (window as any).__storageTest.pending.length)).toBe(1);
}

test("storage loads only on Data and displays all categories, file count, timestamp and exact u64 bytes", async ({ page }) => {
  const max = "18446744073709551615";
  const result = usage({ totalBytes: max, fileCount: 1, categories: categories.map((category) => ({ category, bytes: category === "originals" ? max : "0", files: category === "originals" ? 1 : 0, failed: 0, skipped: 0, complete: true })) });
  await prepare(page, result);
  expect(await count(page)).toBe(0);
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  expect(await count(page)).toBe(0);
  await dataTab(page).click();
  // Folded away: nothing is measured until the row is opened.
  await expect(page.getByRole("heading", { name: "Backup & data", exact: true })).toBeVisible();
  expect(await count(page)).toBe(0);
  await openAdvancedSettings(page);
  const section = region(page);
  await expect(section.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
  await expect(section.locator("dl > div")).toHaveCount(9);
  for (const label of labels) await expect(section.getByText(label, { exact: true })).toBeVisible();
  await expect(amount(section, "Total usage")).toHaveText("16.0 EB");
  await expect(amount(section, "Total usage")).toHaveAttribute("title", "18,446,744,073,709,551,615 B");
  await expect(amount(section, "Original images")).toHaveAttribute("title", "18,446,744,073,709,551,615 B");
  await expect(section.locator("time")).toHaveAttribute("datetime", new Date(measuredAtMs).toISOString());
  await expect(section).toContainText("1 file checked");
  await expect(section).toContainText("allocated disk space may differ");
  await expect(section).toContainText("WebView browser data is excluded");
  expect(await count(page)).toBe(1);
});

test("a pending measurement disables refresh and coalesces rapid tab re-entry", async ({ page }) => {
  await prepare(page);
  await configure(page, { mode: "hold" });
  await openData(page);
  await pending(page);
  await expect(region(page).getByRole("status")).toHaveText("Measuring storage usage…");
  const refresh = region(page).getByRole("button", { name: "Refresh", exact: true });
  await expect(refresh).toBeDisabled();
  const rect = (await refresh.boundingBox())!;
  await page.mouse.dblclick(rect.x + rect.width / 2, rect.y + rect.height / 2);
  for (let index = 0; index < 3; index++) {
    await generalTab(page).click();
    await dataTab(page).click();
  }
  expect(await count(page)).toBe(1);
  await expect(region(page).getByRole("button", { name: "Refresh", exact: true })).toBeDisabled();
  await configure(page, { mode: "ok" });
  await release(page);
  await expect(amount(region(page), "Total usage")).toHaveAttribute("title", "36,864 B");
  await expect(region(page).getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
  await expect(region(page).getByRole("status")).toHaveCount(0);
  expect(await count(page)).toBe(1);
});

test("partial and capped scans label the known minimum and incomplete categories, then retry replaces them", async ({ page }) => {
  const partial = usage({ complete: false, failed: 2, skipped: 3, limitReached: true });
  partial.categories[1] = { ...partial.categories[1], complete: false, failed: 2, skipped: 3 };
  await prepare(page, partial);
  await openData(page);
  const section = region(page);
  await expect(section.getByRole("alert")).toContainText("Failed: 2 · Skipped: 3");
  await expect(section.getByRole("alert")).toContainText("item, depth or time limit");
  await expect(amount(section, "Known minimum usage")).toHaveAttribute("title", "36,864 B");
  await expect(section.getByText("Total usage", { exact: true })).toHaveCount(0);
  await expect(section.locator("dt").filter({ hasText: "Original images" })).toContainText("Partially checked");
  await expect(section.locator("dt").filter({ hasText: "Database" })).not.toContainText("Partially checked");
  const next = usage({ measuredAtMs: measuredAtMs + 60_000 });
  await configure(page, { result: next });
  await section.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(section.getByRole("alert")).toHaveCount(0);
  await expect(amount(section, "Total usage")).toHaveAttribute("title", "36,864 B");
  await expect(section.locator("time")).toHaveAttribute("datetime", new Date(next.measuredAtMs).toISOString());
  expect(await count(page)).toBe(2);
});

test("refresh failure keeps the last measured bytes and timestamp until a successful retry", async ({ page }) => {
  await prepare(page);
  await openData(page);
  const section = region(page);
  await expect(amount(section, "Total usage")).toHaveAttribute("title", "36,864 B");
  await configure(page, { mode: "fail" });
  await section.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(section.getByRole("alert")).toContainText("injected_storage_failure");
  await expect(amount(section, "Total usage")).toHaveAttribute("title", "36,864 B");
  await expect(section.locator("time")).toHaveAttribute("datetime", new Date(measuredAtMs).toISOString());
  const next = usage({ totalBytes: "40960", measuredAtMs: measuredAtMs + 60_000 });
  next.categories[0].bytes = "5120";
  await configure(page, { mode: "ok", result: next });
  await section.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(section.getByRole("alert")).toHaveCount(0);
  await expect(amount(section, "Total usage")).toHaveAttribute("title", "40,960 B");
  await expect(section.locator("time")).toHaveAttribute("datetime", new Date(next.measuredAtMs).toISOString());
  expect(await count(page)).toBe(3);
});

test("initial failure and malformed byte counts show retry without inventing zero storage", async ({ page }) => {
  await prepare(page);
  await configure(page, { mode: "fail" });
  await openData(page);
  const section = region(page);
  await expect(section.getByRole("alert")).toContainText("injected_storage_failure");
  await expect(section.locator("dl")).toHaveCount(0);
  await configure(page, { mode: "ok", result: usage({ totalBytes: "-1" }) });
  await section.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(section.getByRole("alert")).toContainText("Invalid storage byte count");
  await expect(section.locator("dl")).toHaveCount(0);
  await configure(page, { result: usage() });
  await section.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(amount(section, "Total usage")).toHaveAttribute("title", "36,864 B");
  await expect(section.getByRole("alert")).toHaveCount(0);
});

test("a late failure after leaving Data does not leak an alert and re-entry starts a fresh measurement", async ({ page }) => {
  await prepare(page);
  await configure(page, { mode: "hold" });
  await openData(page);
  await pending(page);
  await generalTab(page).click();
  await configure(page, { mode: "fail" });
  await release(page);
  await expect(region(page)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await configure(page, { mode: "ok", result: usage({ measuredAtMs: measuredAtMs + 120_000 }) });
  await dataTab(page).click();
  await expect(amount(region(page), "Total usage")).toHaveAttribute("title", "36,864 B");
  await expect(region(page).getByRole("alert")).toHaveCount(0);
  await expect(region(page).locator("time")).toHaveAttribute("datetime", new Date(measuredAtMs + 120_000).toISOString());
  expect(await count(page)).toBe(2);
});

test("storage values, partial guidance and retry remain reachable in narrow windows at maximum font size across skins", async ({ page }, testInfo) => {
  for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
    const view = await page.context().newPage();
    await view.setViewportSize({ width: 480, height: 640 });
    const partial = usage({ complete: false, failed: 12345, skipped: 67890, limitReached: true });
    await prepare(view, partial, { theme, fontSize: 20 });
    await expect.poll(() => view.locator("html").evaluate((element) => (element as HTMLElement).dataset.skin ?? "fluent")).toBe(theme);
    await openData(view);
    const section = region(view);
    await expect(section.getByRole("alert")).toContainText("Failed: 12,345 · Skipped: 67,890");
    await section.scrollIntoViewIfNeeded();
    const geometry = await section.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const cells = [...node.querySelectorAll("dt, dd, button")].map((cell) => {
        const box = cell.getBoundingClientRect();
        return { left: box.left, right: box.right, scrollWidth: cell.scrollWidth, clientWidth: cell.clientWidth };
      });
      return { width: innerWidth, left: rect.left, right: rect.right, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, cells };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(-1);
    expect(geometry.right).toBeLessThanOrEqual(geometry.width + 1);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
    for (const cell of geometry.cells) {
      expect(cell.left).toBeGreaterThanOrEqual(geometry.left - 1);
      expect(cell.right).toBeLessThanOrEqual(geometry.right + 1);
      expect(cell.scrollWidth).toBeLessThanOrEqual(cell.clientWidth + 1);
    }
    await section.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(() => count(view)).toBe(2);
    if (theme === "paper") await view.screenshot({ path: testInfo.outputPath("storage-paper-480-font20.png"), fullPage: true });
    await view.close();
  }
});
