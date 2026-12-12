import { expect, test, type Page } from "@playwright/test";
import { applyPanel, openApp } from "./mock";

const applyTrigger = (page: Page) => page.getByRole("button", { name: "Apply to existing notes…", exact: true });
async function openBackground(page: Page) {
  await openApp(page, "settings");
  await page.getByRole("navigation").getByRole("button", { name: "Notes", exact: true }).click();
}
async function openChoice(page: Page) {
  await applyTrigger(page).focus();
  await page.keyboard.press("Enter");
  await expect(applyPanel(page)).toBeVisible();
}

test("settings keyboard opens the apply choices at the first checkbox", async ({ page }, testInfo) => {
  await openBackground(page);
  await openChoice(page);
  await expect(applyPanel(page).getByRole("checkbox", { name: "Color", exact: true })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath("settings-choice-focus.png") });
});

test("settings cancel returns focus to the apply trigger", async ({ page }) => {
  await openBackground(page);
  await openChoice(page);
  await applyPanel(page).getByRole("button", { name: "Cancel", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(applyTrigger(page)).toBeFocused();
});

test("settings count failure returns focus after the choices disappear", async ({ page }) => {
  await openBackground(page);
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd === "notes_count_active"
      ? new Promise((_resolve, reject) => { target.__failCount = () => reject(new Error("injected_count_error")); })
      : invoke(cmd, args);
  });
  await openChoice(page);
  await applyPanel(page).getByRole("checkbox", { name: "Color", exact: true }).focus();
  await page.evaluate(() => (window as any).__failCount());
  await expect(applyPanel(page)).toHaveCount(0);
  await expect(page.getByText("injected_count_error", { exact: false })).toBeVisible();
  await expect(applyTrigger(page)).toBeFocused();
});

for (const leavePanel of ["stay", "navigation", "pointer"] as const) {
  test(`settings apply completion ${leavePanel === "stay" ? "returns focus to its trigger" : `preserves the user's ${leavePanel} destination`}`, async ({ page }) => {
    await openBackground(page);
    await page.evaluate(() => { (window as any).__mock.apply = "hold"; });
    await openChoice(page);
    await applyPanel(page).getByRole("checkbox", { name: "Color", exact: true }).check();
    const apply = applyPanel(page).getByRole("button", { name: "Apply", exact: true });
    await expect(apply).toBeEnabled();
    await apply.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingApplies.length)).toBe(1);
    const navigation = page.getByRole("navigation").getByRole("button", { name: "Display & text", exact: true });
    if (leavePanel === "navigation") await navigation.focus();
    if (leavePanel === "pointer") await page.locator("main").click({ position: { x: 2, y: 2 } });
    await page.evaluate(() => (window as any).__mock.pendingApplies.splice(0).forEach((resolve: () => void) => resolve()));
    await expect(applyPanel(page)).toHaveCount(0);
    await expect(leavePanel === "navigation" ? navigation : leavePanel === "pointer" ? page.locator("body") : applyTrigger(page)).toBeFocused();
  });
}

test("settings failed apply keeps choices and restores keyboard retry access", async ({ page }) => {
  await openBackground(page);
  await page.evaluate(() => { (window as any).__mock.apply = "fail"; });
  await openChoice(page);
  const color = applyPanel(page).getByRole("checkbox", { name: "Color", exact: true });
  await color.check();
  await applyPanel(page).getByRole("button", { name: "Apply", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(applyPanel(page)).toBeVisible();
  await expect(color).toBeChecked();
  await expect(color).toBeFocused();
});

for (const staleResult of ["success", "failure"] as const) {
  test(`settings ignores an obsolete count ${staleResult} after reopening choices`, async ({ page }) => {
    await openBackground(page);
    await page.evaluate(() => {
      const target = window as any;
      const invoke = target.__TAURI_INTERNALS__.invoke;
      target.__counts = [];
      target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd === "notes_count_active"
        ? new Promise((resolve, reject) => target.__counts.push({ resolve, reject })) : invoke(cmd, args);
    });
    await openChoice(page);
    await applyPanel(page).getByRole("button", { name: "Cancel", exact: true }).click();
    await openChoice(page);
    await page.evaluate(() => (window as any).__counts[1].resolve(7));
    await expect(applyPanel(page)).toContainText("7 notes will change.");
    await applyPanel(page).getByRole("checkbox", { name: "Color", exact: true }).focus();
    await page.evaluate((result) => {
      const old = (window as any).__counts[0];
      if (result === "success") old.resolve(99); else old.reject(new Error("obsolete_count_error"));
    }, staleResult);
    await expect(applyPanel(page)).toContainText("7 notes will change.");
    await expect(applyPanel(page).getByRole("checkbox", { name: "Color", exact: true })).toBeFocused();
    await expect(page.getByText("obsolete_count_error", { exact: false })).toHaveCount(0);
  });
}

async function libraryFixture(page: Page, count: number, trash = false) {
  await openApp(page, "library", { note: { deletedAt: trash ? 1 : null } });
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.evaluate(({ count, trash }) => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    let rows = Array.from({ length: count }, (_, i) => ({ ...target.__mock.note, id: i + 1, title: `Note ${i + 1}`, deletedAt: trash ? 1 : null }));
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => {
      if (cmd === "notes_page") return Promise.resolve({ items: rows, nextOffset: null });
      if (["note_delete", "note_purge", "note_restore", "note_hide"].includes(cmd)) {
        return new Promise<void>((resolve) => {
          target.__removeFromList = () => {
            rows = rows.filter((row) => row.id !== args.id);
            target.__mock.emit("note://changed", { id: args.id });
          };
          target.__resolveRemoval = resolve;
          target.__finishRemoval = () => { target.__removeFromList(); resolve(); };
        });
      }
      return invoke(cmd, args);
    };
    target.__mock.emit("note://changed", { id: 0 });
  }, { count, trash });
  if (trash) await page.locator("aside button").nth(4).click();
  await expect(page.getByRole("article", { name: "Note 1", exact: true })).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(count);
}

for (const removed of [1, 3]) {
  test(`library trashing card ${removed} focuses the nearest remaining card after refresh`, async ({ page }, testInfo) => {
    await libraryFixture(page, 3);
    const card = page.getByRole("article", { name: `Note ${removed}`, exact: true });
    await card.focus();
    await card.getByRole("button", { name: "Move to trash", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.evaluate(() => (window as any).__finishRemoval());
    await expect(card).toHaveCount(0);
    await expect(page.getByRole("article", { name: "Note 2", exact: true })).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath("library-removal-focus.png") });
  });
}

test("library permanent deletion of the last card returns focus to search", async ({ page }) => {
  await libraryFixture(page, 1, true);
  const card = page.getByRole("article", { name: "Note 1", exact: true });
  await card.focus();
  await card.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await card.getByRole("button", { name: "Confirm permanent deletion", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.evaluate(() => (window as any).__finishRemoval());
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Search notes…", exact: true })).toBeFocused();
});

for (const destination of ["search", "card", "pointer", "scope"] as const) {
  test(`library async removal preserves focus moved to another ${destination}`, async ({ page }) => {
    await libraryFixture(page, 3);
    const card = page.getByRole("article", { name: "Note 1", exact: true });
    await card.focus();
    await card.getByRole("button", { name: "Move to trash", exact: true }).focus();
    await page.keyboard.press("Enter");
    const next = destination === "search" ? page.getByRole("textbox", { name: "Search notes…", exact: true })
      : destination === "card" ? page.getByRole("article", { name: "Note 3", exact: true })
      : destination === "scope" ? page.getByRole("complementary").getByRole("button", { name: "Hidden", exact: true }) : page.locator("body");
    if (destination === "pointer") await page.locator("main").click({ position: { x: 2, y: 2 } });
    else if (destination === "scope") await next.click();
    else await next.focus();
    await page.evaluate(() => (window as any).__finishRemoval());
    await expect(card).toHaveCount(0);
    await expect(next).toBeFocused();
  });
}

for (const action of ["restore", "hide", "early-list"] as const) {
  test(`library ${action} removal recovers focus at the actual list commit`, async ({ page }) => {
    await libraryFixture(page, 2, action === "restore");
    if (action === "hide") await page.getByRole("complementary").getByRole("button", { name: "Open notes", exact: true }).click();
    const card = page.getByRole("article", { name: "Note 1", exact: true });
    await card.focus();
    await card.getByRole("button", { name: action === "restore" ? "Restore" : action === "hide" ? "Hide" : "Move to trash", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.evaluate((early) => {
      const target = window as any;
      if (early) target.__removeFromList(); else target.__finishRemoval();
    }, action === "early-list");
    await expect(card).toHaveCount(0);
    const next = page.getByRole("article", { name: "Note 2", exact: true });
    await expect(next).toBeFocused();
    if (action === "early-list") {
      await page.evaluate(() => (window as any).__resolveRemoval());
      await expect(next).toBeFocused();
    }
  });
}
