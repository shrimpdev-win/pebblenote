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
  // Ctrl+Z leaves the keys on the list.
  await expect(page.getByRole("listbox")).toBeFocused();
  await page.clock.runFor(6000);
  expect(await deletes(page)).toEqual([]);
});

test("deleting the current card moves on to the one that takes its place; undo selects it again", async ({ page }) => {
  await openApp(page, "flyout", { clips: [1, 2, 3, 4].map((id) => ({ id, preview: `Clip ${id}` })) });
  const list = page.getByRole("listbox");
  const current = (id: number) => expect(list).toHaveAttribute("aria-activedescendant", `clip-${id}`);
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await page.locator("#clip-2").click();
  await page.keyboard.press("Delete");
  await current(3);
  await page.keyboard.press("Control+z");
  await current(2);
  // The last card has no successor: the one before it takes over.
  await page.locator("#clip-4").click();
  await page.locator("#clip-4").getByRole("button", { name: "Delete (Del)", exact: true }).click();
  await current(3);
  await undo.click();
  await current(4);
  // Deleting another card leaves the current one alone.
  await page.locator("#clip-1").hover();
  await page.locator("#clip-1").getByRole("button", { name: "Delete (Del)", exact: true }).click();
  await expect(page.locator("#clip-1")).toHaveCount(0);
  await current(4);
  await undo.click();
  // A batch delete continues after the removed cards.
  await page.locator("#clip-2").click({ modifiers: ["Control"] });
  await page.locator("#clip-3").click({ modifiers: ["Control"] });
  await page.keyboard.press("Delete");
  await current(4);
  await undo.click();
  await current(2);
});

test("the undo window waits while the pointer or the focus is on the toast", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Delete");
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await undo.hover();
  await page.clock.runFor(10_000);
  expect(await deletes(page)).toEqual([]);
  // Leaving starts the five seconds again.
  await page.mouse.move(0, 0);
  await page.clock.runFor(4900);
  expect(await deletes(page)).toEqual([]);
  await undo.focus();
  await page.clock.runFor(10_000);
  expect(await deletes(page)).toEqual([]);
  await undo.blur();
  await page.clock.runFor(5000);
  await expect.poll(() => deletes(page)).toEqual([[1]]);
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

/** SQLite hands the highest deleted id to the next insert: a delete, then a copy that gets the same id. */
async function reuseDeletedId(page: Page) {
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      const result = await invoke(cmd, args);
      if (cmd !== "clip_delete") return result;
      const rows = target.__mock.clips;
      for (const id of args.ids) {
        const index = rows.findIndex((row: any) => row.id === id);
        if (index >= 0) rows.splice(index, 1);
      }
      target.__mock.emit("clip://removed", { ids: args.ids });
      return args.ids.length;
    };
    target.__copyAgain = (id: number, preview: string, at: number) => {
      const rows = target.__mock.clips;
      rows.push({ ...rows[0], id, preview, pinned: false, createdAt: at, lastUsedAt: at });
      target.__mock.emit("clip://added", { id });
    };
  });
}
const copyAgain = (page: Page, id: number, preview: string, at: number) =>
  page.evaluate(([id, preview, at]) => (window as any).__copyAgain(id, preview, at), [id, preview, at] as const);
const emit = (page: Page, event: string, payload: unknown = null) =>
  page.evaluate(([event, payload]) => (window as any).__mock.emit(event, payload), [event, payload] as const);

for (const reset of [true, false]) {
  test(`a clip copied after a delete shows although it took the deleted id (reopened, reset ${reset})`, async ({ page }) => {
    await open(page);
    await reuseDeletedId(page);
    await page.keyboard.press("Delete");
    await emit(page, "flyout://hidden");
    await expect.poll(() => deletes(page)).toEqual([[1]]);
    await copyAgain(page, 1, "Copied after the delete", 100);
    await emit(page, "flyout://shown", { reset });
    await expect(page.locator("#clip-1")).toContainText("Copied after the delete");
    await expect(page.getByRole("option")).toHaveCount(2);

    // The new clip is an ordinary one: it can be deleted, and its id reused, once more.
    await page.locator("#clip-1").click();
    await page.keyboard.press("Delete");
    await expect(page.locator("#clip-1")).toHaveCount(0);
    await page.clock.runFor(5000);
    await expect.poll(() => deletes(page)).toEqual([[1], [1]]);
    await copyAgain(page, 1, "Third clip with this id", 200);
    await page.clock.runFor(150);
    await expect(page.locator("#clip-1")).toContainText("Third clip with this id");
  });
}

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
