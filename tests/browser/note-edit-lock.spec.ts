import { expect, test, type Page } from "@playwright/test";
import { noteLibraryButton, noteLockButton, noteSettingsButton, openApp, patchNote } from "./mock";

const calls = (page: Page, cmd: string) =>
  page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd).map((call: any) => call.args), cmd);
const stored = (page: Page) => page.evaluate(() => (window as any).__mock.note);
const body = (page: Page) => page.locator(".tiptap");
const title = (page: Page) => page.getByRole("textbox", { name: "Title", exact: true });
const toolbar = (page: Page) => page.getByRole("button", { name: "Text color / Highlight", exact: true });
const doc = (...content: unknown[]) => JSON.stringify({ type: "doc", content });
const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const lockedNote = { title: "Groceries", doc: doc(paragraph("milk and bread")), contentText: "milk and bread", editLocked: true };

async function expectLocked(page: Page, locked = true) {
  await expect(body(page)).toHaveAttribute("contenteditable", String(!locked));
  await expect(noteLockButton(page)).toHaveAttribute("aria-pressed", String(locked));
  await expect(page.locator("[data-note-surface][data-edit-locked]")).toHaveCount(locked ? 1 : 0);
  await expect(toolbar(page)).toHaveCount(locked ? 0 : 1);
  await expect(noteSettingsButton(page)).toHaveCount(locked ? 0 : 1);
  await expect(noteLibraryButton(page)).toHaveCount(locked ? 0 : 1);
}

test("the padlock saves what was typed, then leaves only the title and the text", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 400 });
  await openApp(page, "note-1", { note: { title: "Groceries" }, items: [{ label: "Editor", path: "C:\\Tools\\Editor.lnk" }] });
  await expect(page.locator("[data-note-items]")).toHaveCount(1);
  await expectLocked(page, false);
  await body(page).click();
  await page.keyboard.type("milk and bread");
  await page.screenshot({ path: testInfo.outputPath("unlocked.png") });
  await noteLockButton(page).click();
  await expectLocked(page);
  await expect(page.locator("[data-note-items]")).toHaveCount(0);
  await expect(title(page)).toHaveValue("Groceries");
  await expect(title(page)).not.toBeEditable();
  await expect(body(page)).toHaveText("milk and bread");
  const note = await stored(page);
  expect(note.editLocked).toBe(true);
  expect(note.contentText).toContain("milk and bread");
  expect(await calls(page, "note_patch")).toEqual([{ id: 1, patch: { editLocked: true } }]);
  await page.waitForTimeout(300);
  await page.screenshot({ path: testInfo.outputPath("locked-hover.png") });
  await page.mouse.move(-10, -10);
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); window.dispatchEvent(new Event("blur")); });
  await expect(noteLockButton(page)).toHaveCSS("opacity", "0");
  await page.waitForTimeout(300);
  await page.screenshot({ path: testInfo.outputPath("locked-idle.png") });
});

const task = (text: string, checked = false, ...nested: unknown[]) => ({ type: "taskItem", attrs: { checked }, content: [paragraph(text), ...nested] });
const taskList = (...items: unknown[]) => ({ type: "taskList", content: items });
/** Every task in the stored note, in order, as [text, checked]. */
const storedTasks = async (page: Page) => {
  const found: [string, boolean][] = [];
  const walk = (node: any) => {
    if (node.type === "taskItem") found.push([node.content[0].content[0].text, node.attrs.checked]);
    for (const child of node.content ?? []) walk(child);
  };
  walk(JSON.parse((await stored(page)).doc));
  return found;
};

test("a locked note opens locked, and takes no typing, paste or drop", async ({ page }) => {
  await openApp(page, "note-1", { note: { ...lockedNote, doc: doc(paragraph("milk and bread"), taskList(task("call home"))) } });
  await expectLocked(page);
  const before = await stored(page);
  await body(page).getByText("milk and bread").click();
  await page.keyboard.type("x");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Control+b");
  await body(page).evaluate((el) => {
    const data = new DataTransfer();
    data.setData("text/plain", "pasted");
    el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data, clientX: 40, clientY: 60 });
    el.dispatchEvent(drop);
  });
  await title(page).evaluate((input: HTMLInputElement) => input.focus());
  await page.keyboard.type("y");
  await page.waitForTimeout(900);
  await expect(body(page)).not.toContainText("pasted");
  const after = await stored(page);
  expect([after.doc, after.title, after.contentText]).toEqual([before.doc, before.title, before.contentText]);
  // Single clicks never unlock it.
  await expectLocked(page);
  expect(await calls(page, "note_patch")).toEqual([]);
});

test("a locked note still takes ticks, saves them, and stays locked", async ({ page }) => {
  await openApp(page, "note-1", { note: { ...lockedNote, doc: doc(taskList(task("call home", false, taskList(task("mum"))), task("post letter", true))) } });
  await expectLocked(page);
  const boxes = body(page).getByRole("checkbox");
  await boxes.nth(1).click();
  await expect(boxes.nth(1)).toBeChecked();
  await expect(boxes.nth(0)).not.toBeChecked();
  await expect.poll(() => storedTasks(page)).toEqual([["call home", false], ["mum", true], ["post letter", true]]);
  await boxes.nth(2).click();
  await expect(boxes.nth(2)).not.toBeChecked();
  await expect.poll(() => storedTasks(page)).toEqual([["call home", false], ["mum", true], ["post letter", false]]);
  // Two quick ticks are two ticks, not the double-click that unlocks.
  await boxes.nth(0).dblclick();
  await expect(boxes.nth(0)).not.toBeChecked();
  await boxes.nth(0).click();
  await expect(boxes.nth(0)).toBeChecked();
  await expect.poll(() => storedTasks(page)).toEqual([["call home", true], ["mum", true], ["post letter", false]]);
  await expectLocked(page);
  expect(await calls(page, "note_patch")).toEqual([]);
  // The words next to a box are ordinary text: a double-click there does unlock.
  await body(page).getByText("post letter", { exact: true }).dblclick();
  await expectLocked(page, false);
  await boxes.nth(0).click();
  await expect(boxes.nth(0)).not.toBeChecked();
});

test("pointing at a locked note brings back the padlock but no strip across the top", async ({ page }) => {
  await openApp(page, "note-1", { note: lockedNote });
  await expectLocked(page);
  const bar = noteLockButton(page).locator("xpath=..");
  await page.mouse.move(100, 150);
  await expect(noteLockButton(page)).toHaveCSS("opacity", "1");
  await expect(bar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(bar).toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
  await expect(title(page)).toHaveCSS("opacity", "1");
  await page.mouse.move(-10, -10);
  await expect(noteLockButton(page)).toHaveCSS("opacity", "0");
  await expect(bar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

for (const place of ["text", "empty paper", "title", "bar"] as const) test(`a double-click on the ${place} unlocks the note and never reaches the window's maximize handler`, async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 400 });
  await openApp(page, "note-1", { note: lockedNote });
  await expectLocked(page);
  await page.evaluate(() => {
    (window as any).__doublePresses = 0;
    document.addEventListener("mousedown", (e) => { if (e.detail >= 2) (window as any).__doublePresses++; });
  });
  const titleBox = (await title(page).boundingBox())!;
  const text = (await body(page).getByText("milk and bread").boundingBox())!;
  const at = {
    text: [text.x + 20, text.y + text.height / 2],
    "empty paper": [180, 330],
    title: [titleBox.x + titleBox.width / 2, titleBox.y + titleBox.height / 2],
    bar: [220, titleBox.y + titleBox.height / 2],
  }[place];
  await page.mouse.dblclick(at[0], at[1]);
  await expectLocked(page, false);
  expect((await stored(page)).editLocked).toBe(false);
  expect(await page.evaluate(() => (window as any).__doublePresses)).toBe(0);
  // It can be typed in at once, where it was clicked.
  await expect(place === "title" ? title(page) : body(page)).toBeFocused();
  await page.keyboard.type("Z");
  if (place === "title") await expect(title(page)).toHaveValue(/Z/);
  else await expect(body(page)).toContainText("Z");
  if (place === "empty paper") await expect(body(page)).toContainText("milk and breadZ");
});

test("a double-click on the padlock itself: locks an open note once, unlocks a locked one", async ({ page }) => {
  await openApp(page, "note-1", { note: { ...lockedNote, editLocked: false } });
  await expectLocked(page, false);
  await noteLockButton(page).dblclick();
  await expectLocked(page);
  await page.waitForTimeout(300);
  await expectLocked(page);
  // One click does not unlock: the note says how in the tooltip.
  await noteLockButton(page).click();
  await page.waitForTimeout(600);
  await expectLocked(page);
  await expect(noteLockButton(page)).toHaveAttribute("title", "Editing is locked · Double-click to unlock");
  await noteLockButton(page).dblclick();
  await expectLocked(page, false);
  expect((await calls(page, "note_patch")).map((call: any) => call.patch.editLocked)).toEqual([true, false]);
});

test("a single click on a locked note's padlock says how to unlock it, a double-click just unlocks", async ({ page }) => {
  await openApp(page, "note-1", { note: lockedNote });
  await expectLocked(page);
  const hint = page.getByRole("status").filter({ hasText: "Double-click to unlock" });
  await noteLockButton(page).click();
  await expect(hint).toBeVisible();
  await expectLocked(page);
  // It is a passing note, not a message to dismiss.
  await expect(hint).toHaveCount(0, { timeout: 6000 });
  await noteLockButton(page).dblclick();
  await expectLocked(page, false);
  await page.waitForTimeout(800);
  await expect(hint).toHaveCount(0);
});

test("the keyboard switches the lock both ways", async ({ page }) => {
  await openApp(page, "note-1", { note: { ...lockedNote, editLocked: false } });
  await noteLockButton(page).focus();
  await page.keyboard.press("Enter");
  await expectLocked(page);
  await expect(noteLockButton(page)).toBeFocused();
  await page.keyboard.press("Space");
  await expectLocked(page, false);
});

test("a lock that cannot be stored leaves the note editable and says so", async ({ page }) => {
  await openApp(page, "note-1", { note: { ...lockedNote, editLocked: false } });
  await expectLocked(page, false);
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "note_patch") throw new Error("injected_lock_error");
      return invoke(cmd, args);
    };
  });
  await noteLockButton(page).click();
  await expect(page.getByRole("alert")).toContainText("injected_lock_error");
  await expectLocked(page, false);
  await body(page).click();
  await page.keyboard.type("still editable ");
  await expect(body(page)).toContainText("still editable");
});

test("a lock changed elsewhere reaches the open note", async ({ page }) => {
  await openApp(page, "note-1", { note: { ...lockedNote, editLocked: false } });
  await patchNote(page, { editLocked: true });
  await expectLocked(page);
  await patchNote(page, { editLocked: false });
  await expectLocked(page, false);
});

for (const width of [200, 260]) for (const fontSize of [13, 20]) test(`a locked ${width}px note at ${fontSize}px text shows its title and the padlock`, async ({ browser }, testInfo) => {
  const context = await browser.newContext({ viewport: { width, height: 180 } });
  try {
    const page = await context.newPage();
    await openApp(page, "note-1", { fontSize, note: { ...lockedNote, alwaysOnTop: true } });
    await expectLocked(page);
    await page.mouse.move(60, 120);
    await expect(page.locator("[data-note-place]")).toHaveCount(0);
    const lock = (await noteLockButton(page).boundingBox())!;
    expect(lock.x + lock.width).toBeLessThanOrEqual(width);
    expect(lock.width).toBeGreaterThanOrEqual(23.98);
    expect((await title(page).boundingBox())!.width).toBeGreaterThan(40);
    await page.screenshot({ path: testInfo.outputPath("locked-narrow.png") });
  } finally { await context.close(); }
});
