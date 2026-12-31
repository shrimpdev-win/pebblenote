import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

const clips = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, preview: `Clip ${i + 1}` }));
const notes = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, title: `Note ${i + 1}` }));
const calls = (page: Page, cmd: string) => page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd).map((call: any) => call.args), cmd);

test("clipboard Ctrl/Shift selection deletes together and undo restores the entire selection", async ({ page }) => {
  await page.clock.install();
  await openApp(page, "flyout", { clips });
  await expect(page.getByRole("option")).toHaveCount(6);
  await page.locator("#clip-2").click({ modifiers: ["Control"] });
  await page.locator("#clip-4").click({ modifiers: ["Shift"] });
  await expect(page.getByRole("option", { selected: true })).toHaveCount(3);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(3);
  expect(await calls(page, "clip_delete")).toEqual([]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(6);
  await page.clock.runFor(6000);
  expect(await calls(page, "clip_delete")).toEqual([]);
});

test("clipboard batch delete commits exact selected IDs after its undo period", async ({ page }) => {
  await page.clock.install();
  await openApp(page, "flyout", { clips });
  await page.locator("#clip-2").click({ modifiers: ["Control"] });
  await page.locator("#clip-4").click({ modifiers: ["Control"] });
  await page.keyboard.press("Delete");
  await page.clock.runFor(5100);
  expect(await calls(page, "clip_delete")).toEqual([{ ids: [2, 4] }]);
});

test("selection mode keys in the empty search box never touch a card that was not picked", async ({ page }) => {
  await page.clock.install();
  await openApp(page, "flyout", { clips });
  await page.locator("#clip-1").click({ modifiers: ["Control"] });
  await page.locator("#clip-2").click({ modifiers: ["Control"] });
  const search = page.getByRole("combobox");
  await search.focus();
  // The cursor rests on a card that is not picked.
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  await expect(search).toHaveAttribute("aria-activedescendant", "clip-5");
  await page.keyboard.press("Control+s");
  await page.keyboard.press("Control+p");
  await expect(page.getByText("0 selected", { exact: true })).toBeVisible();
  // Nothing picked: nothing happens to the cursor's card either.
  for (const key of ["Delete", "Control+p", "Control+s", "Control+m"]) await page.keyboard.press(key);
  // Space picks the cursor's card; Delete then removes that one alone.
  await page.keyboard.press("Space");
  await page.keyboard.press("Delete");
  await page.clock.runFor(5100);
  expect(await calls(page, "clips_save_zip")).toEqual([{ ids: [1, 2] }]);
  expect(await calls(page, "clips_pin_many")).toEqual([{ ids: [1, 2], pinned: true }]);
  expect(await calls(page, "clip_delete")).toEqual([{ ids: [5] }]);
  for (const cmd of ["clip_pin", "clip_save_file", "clip_to_note"]) expect(await calls(page, cmd)).toEqual([]);
});

test("Ctrl+A in the empty search box does not arm Delete against the whole history", async ({ page }) => {
  await page.clock.install();
  await openApp(page, "flyout", { clips });
  await expect(page.getByRole("option")).toHaveCount(6);
  await page.getByRole("combobox").focus();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await page.clock.runFor(5100);
  expect(await calls(page, "clip_delete")).toEqual([{ ids: [1] }]);
  await expect(page.getByRole("option")).toHaveCount(5);
});

test("clipboard selection supports batch pinning, failed retries and scope reset", async ({ page }) => {
  await openApp(page, "flyout", { clips });
  await page.getByRole("listbox").focus();
  await page.keyboard.press("Control+a");
  await expect(page.getByRole("option", { selected: true })).toHaveCount(6);
  await page.evaluate(() => { (window as any).__mock.pinMany = "fail"; });
  await page.getByRole("button", { name: "Pin", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "injected_pin_many_error" })).toBeVisible();
  await expect(page.getByRole("option", { selected: true })).toHaveCount(6);
  await page.evaluate(() => { (window as any).__mock.pinMany = "ok"; });
  await page.getByRole("button", { name: "Pin", exact: true }).click();
  await expect(page.getByText("0 selected", { exact: true })).toBeVisible();
  expect((await calls(page, "clips_pin_many")).at(-1)).toEqual({ ids: [1, 2, 3, 4, 5, 6], pinned: true });
  await page.locator("#clip-2").click();
  await page.getByRole("combobox").fill("Clip 1");
  await expect(page.getByRole("button", { name: "Select multiple", exact: true })).toBeVisible();
  await page.keyboard.press("Control+a");
  expect(await page.getByRole("combobox").evaluate((el: HTMLInputElement) => el.selectionEnd! - el.selectionStart!)).toBe(6);
});

test("note checkboxes and shift range perform bulk hide and preserve failed selections", async ({ page }) => {
  await openApp(page, "library", { notes });
  await page.getByRole("button", { name: "Select multiple", exact: true }).click();
  await page.getByRole("checkbox", { name: "Select note: Note 2", exact: true }).check();
  await page.locator('[data-note-id="4"] h3').click({ modifiers: ["Shift"] });
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(3);
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");
  await page.getByRole("checkbox", { name: "Select note: Note 5", exact: true }).click({ modifiers: ["Shift"] });
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(4);
  await page.getByRole("checkbox", { name: "Select note: Note 5", exact: true }).uncheck();
  await page.evaluate(() => { (window as any).__mock.bulkFailures = [3]; });
  await page.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("2 completed; 1 failed");
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(1);
  await expect(page.getByRole("checkbox", { name: "Select note: Note 3", exact: true })).toBeChecked();
  expect(await calls(page, "notes_bulk")).toEqual([{ ids: [2, 3, 4], action: "hide" }]);
});

test("a failed note save leaves all selected notes available and blocks duplicate batch requests", async ({ page }) => {
  await openApp(page, "library", { notes });
  await page.locator('[data-note-id="1"]').focus();
  await page.keyboard.press("Control+a");
  await page.evaluate(() => { (window as any).__mock.bulk = "hold"; });
  const action = page.getByRole("button", { name: "Move to trash", exact: true });
  await action.click();
  await expect(action).toBeDisabled();
  await expect(page.getByRole("checkbox").first()).toBeDisabled();
  await page.evaluate(() => { const mock = (window as any).__mock; mock.bulk = "fail"; mock.pendingBulk.splice(0).forEach((resolve: () => void) => resolve()); });
  await expect(page.getByRole("alert")).toContainText("injected_batch_save_error");
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(6);
  expect(await calls(page, "notes_bulk")).toHaveLength(1);
});

test("empty trash confirms all pages despite search and excludes a note trashed after confirmation", async ({ page }) => {
  const trash = Array.from({ length: 125 }, (_, i) => ({ id: i + 1, title: `Trash ${i + 1}`, deletedAt: 1, visible: false }));
  await openApp(page, "library", { notes: [...trash, { id: 200, title: "Active" }] });
  await page.getByRole("button", { name: "Trash", exact: true }).click();
  await page.getByRole("textbox", { name: "Search notes" }).fill("Trash 1");
  await page.getByRole("button", { name: "Empty trash", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("all 125 notes");
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  expect(await calls(page, "notes_bulk")).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Empty trash", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Empty trash", exact: true }).click();
  await page.evaluate(() => { (window as any).__mock.notes.push({ ...(window as any).__mock.notes[0], id: 300, title: "New trash" }); });
  await dialog.getByRole("button", { name: "Delete 125 notes permanently", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const batch = (await calls(page, "notes_bulk"))[0];
  expect(batch.action).toBe("purge");
  expect(batch.ids).toEqual(Array.from({ length: 125 }, (_, i) => i + 1));
  expect(await page.evaluate(() => (window as any).__mock.notes.map((entry: any) => entry.id))).toEqual([200, 300]);
});

test("selected trash can be restored and permanent deletion requires confirmation", async ({ page }) => {
  await openApp(page, "library", { notes: notes.map((note) => ({ ...note, visible: false, deletedAt: 1 })) });
  await page.getByRole("button", { name: "Trash", exact: true }).click();
  await page.locator('[data-note-id="2"] h3').click({ modifiers: ["Control"] });
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(page.locator('[data-note-id="2"]')).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Select note: Note 3", exact: true }).check();
  await page.getByRole("group", { name: "Batch actions" }).getByRole("button", { name: "Delete permanently", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("delete 1 note?");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await calls(page, "notes_bulk")).toEqual([{ ids: [2], action: "restore" }]);
});

test("loaded selection includes later pages only when explicitly selected, and filters clear selection", async ({ page }) => {
  await openApp(page, "library", { notes: Array.from({ length: 55 }, (_, i) => ({ id: i + 1, title: `Paged ${i + 1}` })) });
  await page.getByRole("button", { name: "Select multiple", exact: true }).click();
  await page.getByRole("button", { name: "Select all loaded", exact: true }).click();
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(50);
  await page.getByRole("button", { name: "Load more", exact: true }).click();
  await expect(page.getByRole("checkbox")).toHaveCount(55);
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(50);
  await page.getByRole("button", { name: "Select all loaded", exact: true }).click();
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(55);
  await page.getByRole("textbox", { name: "Search notes" }).fill("Paged 1");
  await expect(page.getByRole("checkbox")).toHaveCount(0);
});

const hashes = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
test("note background can clear all candidates, reselect, or explicitly apply no background", async ({ page }) => {
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>' }));
  // A note that draws from several images opens its settings popup in the "pick several" mode.
  await openApp(page, "notepanel-1", { note: { bgHash: hashes[0], bgChoices: hashes }, settings: { noteBackgrounds: hashes } });
  const gallery = page.getByRole("group", { name: "Background image", exact: true });
  const thumbs = gallery.getByRole("button", { name: /^Saved background \d+$/ });
  const ticked = gallery.locator('button[aria-pressed="true"]').filter({ has: page.locator("img") });
  await expect(page.getByRole("switch", { name: "Pick several and use one at random", exact: true })).toBeChecked();
  await expect(ticked).toHaveCount(3);
  const apply = gallery.getByRole("button", { name: "Apply a random selection", exact: true });
  await expect(apply).toBeDisabled();
  // Unticking every candidate is a draft; nothing is saved yet.
  for (let index = 0; index < 3; index++) await thumbs.nth(index).click();
  await expect(ticked).toHaveCount(0);
  expect(await calls(page, "note_patch")).toHaveLength(0);
  const applyClear = gallery.getByRole("button", { name: "Apply cleared selection", exact: true });
  await expect(applyClear).toBeEnabled();
  // Reselecting turns the action back into an ordinary selection ...
  await thumbs.nth(1).click();
  await expect(apply).toBeEnabled();
  await expect(applyClear).toHaveCount(0);
  await thumbs.nth(1).click();
  // ... and the cleared selection is applied only when asked for.
  await applyClear.click();
  await expect.poll(() => calls(page, "note_patch")).toEqual([{ id: 1, patch: { backgroundChoices: [] } }]);
  await expect(gallery.getByRole("button", { name: "None", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => (window as any).__mock.settings.noteBackgrounds)).toEqual(hashes);
  await expect(thumbs).toHaveCount(3);

  // "None" applies no background in one step, whatever is ticked.
  await openApp(page, "notepanel-1", { note: { bgHash: hashes[0], bgChoices: hashes }, settings: { noteBackgrounds: hashes } });
  await gallery.getByRole("button", { name: "None", exact: true }).click();
  await expect.poll(() => calls(page, "note_patch")).toEqual([{ id: 1, patch: { background: "" } }]);
  await expect(ticked).toHaveCount(0);
  expect(await page.evaluate(() => ({ hash: (window as any).__mock.note.bgHash, choices: (window as any).__mock.note.bgChoices, gallery: (window as any).__mock.settings.noteBackgrounds })))
    .toEqual({ hash: null, choices: [], gallery: hashes });
});

test("default background clear persists once and keeps the saved image gallery", async ({ page }) => {
  await openApp(page, "settings", { settings: { noteBackgrounds: hashes, defaultNoteBg: { hash: hashes[0], tint: 64, blur: false, pos: 50 }, defaultNoteBgChoices: hashes } });
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await page.getByRole("button", { name: "Clear selection", exact: true }).click();
  await expect.poll(() => calls(page, "settings_update")).toEqual([{ patch: { clearDefaultNoteBg: true, defaultNoteBgChoices: [] } }]);
  expect(await page.evaluate(() => (window as any).__mock.settings.noteBackgrounds)).toEqual(hashes);
  await expect(page.getByRole("button", { name: "Clear selection", exact: true })).toBeDisabled();
});
