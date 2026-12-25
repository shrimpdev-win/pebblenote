import { expect, test, type Page } from "@playwright/test";
import { openApp, patchNote } from "./mock";

const calls = (page: Page, cmd: string) =>
  page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd).map((call: any) => call.args), cmd);

const placement = (page: Page) => page.getByRole("group", { name: "Placement", exact: true });
const place = (page: Page, name: "Normal" | "On top" | "Desktop") => placement(page).getByRole("button", { name, exact: true });

test("Desktop in the settings popup pins the note, and Normal takes it off again", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { title: "Games" } });
  // The three placements sit side by side; Desktop is the last of them.
  await expect(placement(page).getByRole("button")).toHaveText(["Normal", "On top", "Desktop"]);
  const desk = place(page, "Desktop");
  await expect(desk).toHaveAttribute("aria-pressed", "false");
  await expect(placement(page)).toHaveAccessibleDescription(/like any window/);

  // No confirmation: the note is pinned where it is.
  await desk.click();
  await expect.poll(() => calls(page, "note_desk_attach")).toEqual([{ id: 1 }]);
  await expect(desk).toHaveAttribute("aria-pressed", "true");
  await expect(placement(page)).toHaveAccessibleDescription(/behind your other windows/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await calls(page, "note_panel_close")).toEqual([]);

  await place(page, "Normal").click();
  await expect.poll(() => calls(page, "note_desk_detach")).toEqual([{ id: 1 }]);
  await expect(desk).toHaveAttribute("aria-pressed", "false");
  await expect(place(page, "Normal")).toHaveAttribute("aria-pressed", "true");
  // Leaving the desktop for "Normal" also makes sure the note is not kept on top.
  expect(await calls(page, "note_patch")).toEqual([{ id: 1, patch: { alwaysOnTop: false } }]);
});

test("a note pinned to the desktop says so in its bar, stays editable and is never swapped for another window", async ({ page }) => {
  await openApp(page, "note-1", { note: { title: "Games" } });
  const chip = page.locator("[data-note-place]");
  await expect(chip).toHaveCount(0);
  // Pinned from the popup: the backend announces the change to the note window.
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.invoke("note_desk_attach", { id: 1 }));
  await expect(chip).toHaveAttribute("data-note-place", "desk");
  await expect(chip.locator('[data-window-control-icon="magnet"]')).toHaveCount(1);
  await expect(chip).toHaveAttribute("title", /behind your other windows/);
  // The chip sits just before the bar's buttons; Settings is where the placement is changed.
  const order = await page.locator("[data-note-surface] > [data-tauri-drag-region]").evaluate((bar) =>
    [...bar.children].map((child) => child.getAttribute("data-note-place") ?? child.getAttribute("aria-label") ?? child.tagName.toLowerCase()));
  expect(order.slice(-5)).toEqual(["desk", "Lock editing", "Open the note library (all notes, hidden notes)", "Settings for this note (colour, background, placement)", "Hide (you can reopen it from the library)"]);
  expect(await calls(page, "note_flush_ack")).toEqual([]);
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
  await page.locator(".tiptap").click();
  await page.keyboard.type("still editable");
  await expect(page.locator(".tiptap")).toContainText("still editable");

  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.invoke("note_desk_detach", { id: 1 }));
  await expect(chip).toHaveCount(0);
  await expect(page.locator(".tiptap")).toContainText("still editable");
});

test("a pinned note opens pinned, and keeping it on top unpins it", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { desk: true } });
  const desk = place(page, "Desktop"), onTop = place(page, "On top");
  await expect(desk).toHaveAttribute("aria-pressed", "true");
  await onTop.click();
  await expect(onTop).toHaveAttribute("aria-pressed", "true");
  await expect(desk).toHaveAttribute("aria-pressed", "false");
  // The note is taken off the desktop first, then kept on top.
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => ["note_desk_detach", "note_patch"].includes(call.cmd)).map((call: any) => [call.cmd, call.args])))
    .toEqual([["note_desk_detach", { id: 1 }], ["note_patch", { id: 1, patch: { alwaysOnTop: true } }]]);
  // ... and pinning gives up "keep on top".
  await desk.click();
  await expect(desk).toHaveAttribute("aria-pressed", "true");
  await expect(onTop).toHaveAttribute("aria-pressed", "false");
  expect(await page.evaluate(() => ({ desk: (window as any).__mock.note.desk, alwaysOnTop: (window as any).__mock.note.alwaysOnTop }))).toEqual({ desk: true, alwaysOnTop: false });
});

test("the note's chip follows the placement: desktop, on top, then none", async ({ page }) => {
  await openApp(page, "note-1", { note: { desk: true } });
  const chip = page.locator("[data-note-place]");
  await expect(chip).toHaveAttribute("data-note-place", "desk");
  await expect(chip).toHaveText("Desktop");
  await patchNote(page, { alwaysOnTop: true });
  await expect(chip).toHaveAttribute("data-note-place", "top");
  await expect(chip).toHaveText("On top");
  await expect(chip).toHaveCount(1);
  await patchNote(page, { alwaysOnTop: false });
  await expect(chip).toHaveCount(0);
});

test("a failed pin is reported and leaves the placement as it was", async ({ page }) => {
  await openApp(page, "notepanel-1");
  await page.evaluate(() => { (window as any).__mock.deskPin = "fail"; });
  const desk = place(page, "Desktop");
  await desk.click();
  await expect(page.getByRole("alert")).toContainText("injected_desk_pin_error");
  await expect(desk).toHaveAttribute("aria-pressed", "false");
  await expect(place(page, "Normal")).toHaveAttribute("aria-pressed", "true");
  await expect(desk).toBeEnabled();
});

test("the library marks pinned notes and detaches them into a window", async ({ page }) => {
  await openApp(page, "library", { note: { desk: true } });
  const card = page.getByRole("article", { name: "Active note" });
  await expect(card).toContainText("On desktop");
  await card.hover();
  await expect(card.getByRole("button", { name: "Hide", exact: true })).toBeVisible();
  const detach = card.getByRole("button", { name: "Detach", exact: true });
  await expect(detach).toHaveAttribute("title", /open it as a note window/);
  await detach.click();
  await expect.poll(() => calls(page, "note_show")).toEqual([{ id: 1 }]);
});
