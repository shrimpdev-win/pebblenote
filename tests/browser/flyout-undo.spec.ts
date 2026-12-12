import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

const deletes = (page: Page) => page.evaluate(
  () => (window as any).__mock.calls.filter((call: any) => call.cmd === "clip_delete").map((call: any) => call.args.ids),
);
const clips = [{ id: 1, preview: "First clip" }, { id: 2, preview: "Second clip", pinned: true }];

async function open(page: Page) {
  await page.clock.install();
  await openApp(page, "flyout", { clips });
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.getByRole("listbox").focus();
}

test("Del hides the clip at once and deletes it only after the undo window (PRD-0.2 D-03)", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Delete");
  await expect(page.locator("#clip-1")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
  expect(await deletes(page)).toEqual([]);
  await page.clock.runFor(5000);
  await expect.poll(() => deletes(page)).toEqual([[1]]);
});

test("Undo and Ctrl+Z bring a deleted clip back without touching the database", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Delete");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.locator("#clip-1")).toHaveCount(1);
  // A pinned clip is protected the same way.
  await page.locator("#clip-2").click();
  await page.keyboard.press("Delete");
  await expect(page.locator("#clip-2")).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await expect(page.locator("#clip-2")).toHaveCount(1);
  await page.clock.runFor(6000);
  expect(await deletes(page)).toEqual([]);
});

test("a second delete writes the first one immediately", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Delete");
  await expect(page.locator("#clip-1")).toHaveCount(0);
  await page.keyboard.press("Delete");
  await expect.poll(() => deletes(page)).toEqual([[1]]);
  await page.clock.runFor(5000);
  await expect.poll(() => deletes(page)).toEqual([[1], [2]]);
});

async function holdDeletes(page: Page) {
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    const removed = new Set<number>();
    const control = target.__deletions = {
      pending: [] as { resolve: () => void; reject: (error: Error) => void }[],
      holdRefresh: false,
      reads: [] as (() => void)[],
    };
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "clip_delete") {
        target.__mock.calls.push({ cmd, args });
        await new Promise<void>((resolve, reject) => control.pending.push({ resolve, reject }));
        args.ids.forEach((id: number) => removed.add(id));
        target.__mock.emit("clip://removed", { ids: args.ids });
        return;
      }
      const result = await invoke(cmd, args);
      if (cmd !== "clips_list") return result;
      const rows = result.filter((row: any) => !removed.has(row.id));
      if (control.holdRefresh) await new Promise<void>((resolve) => control.reads.push(resolve));
      return rows;
    };
  });
}

test("a deleted row stays hidden through a delayed write and a delayed list refresh", async ({ page }) => {
  await open(page);
  await holdDeletes(page);
  await page.keyboard.press("Delete");
  await page.clock.runFor(5000);
  await expect.poll(() => deletes(page)).toEqual([[1]]);
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
  await expect(page.locator("#clip-1")).toHaveCount(0);
  await expect(page.locator("#clip-2")).toHaveAttribute("aria-selected", "true");

  await page.evaluate(() => {
    const control = (window as any).__deletions;
    control.holdRefresh = true;
    control.pending.shift().resolve();
  });
  await page.clock.runFor(150);
  await expect.poll(() => page.evaluate(() => (window as any).__deletions.reads.length)).toBe(1);
  await expect(page.locator("#clip-1")).toHaveCount(0);
  await page.evaluate(() => {
    const control = (window as any).__deletions;
    control.holdRefresh = false;
    control.reads.splice(0).forEach((resolve: () => void) => resolve());
  });
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.locator("#clip-2")).toHaveAttribute("aria-selected", "true");
});

test("a failed delete restores its row and leaves a newer undo action intact", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 480 });
  await open(page);
  await holdDeletes(page);
  await page.keyboard.press("Delete");
  await page.keyboard.press("Delete");
  await expect.poll(() => deletes(page)).toEqual([[1]]);
  await expect(page.getByRole("option")).toHaveCount(0);
  await page.evaluate(() => (window as any).__deletions.pending.shift().reject(new Error("injected_delete_failure")));
  await expect(page.locator("#clip-1")).toHaveCount(1);
  await expect(page.locator("#clip-2")).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("injected_delete_failure");
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeInViewport();
  expect(await page.getByRole("status").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("delete-failure-with-undo.png") });
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.clock.runFor(6000);
  expect(await deletes(page)).toEqual([[1]]);
});
