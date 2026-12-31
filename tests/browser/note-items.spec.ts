import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import { openApp } from "./mock";

const calls = (page: Page, cmd: string) =>
  page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd).map((call: any) => call.args), cmd);
const shelf = (page: Page) => page.getByRole("list", { name: "Registered icons", exact: true });
const labels = (page: Page) => shelf(page).getByRole("listitem").evaluateAll((items) => items.map((item) => item.textContent));

test("icons are drawn under the installed app's image policy", async ({ page }) => {
  // The product CSP (tauri.conf.json) is not applied by the dev server; blob: images are blocked by it.
  const csp: string = JSON.parse(fs.readFileSync("src-tauri/tauri.conf.json", "utf8")).app.security.csp;
  const imgSrc = csp.split(";").map((part) => part.trim()).find((part) => part.startsWith("img-src "));
  expect(imgSrc, "the product policy restricts images").toBeTruthy();
  await page.route("**/*", async (route) => {
    if (route.request().resourceType() !== "document") return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": imgSrc! } });
  });
  const blocked: string[] = [];
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (event) => ((window as any).__blocked ??= []).push(event.blockedURI)));
  await openApp(page, "note-1", { items: [{ label: "Editor", path: "C:\\Tools\\Editor.lnk" }, { label: "Site", path: "C:\\Projects\\Site" }] });
  const images = shelf(page).locator("img");
  await expect(images).toHaveCount(2);
  await expect.poll(() => images.evaluateAll((all) => all.every((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0))).toBe(true);
  blocked.push(...await page.evaluate(() => (window as any).__blocked ?? []));
  expect(blocked, "nothing on the note is blocked by the image policy").toEqual([]);
  // Control: the policy is really in force here, so a blob: image is refused.
  const control = await page.evaluate(() => new Promise<number>((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth);
    img.onerror = () => resolve(0);
    img.src = URL.createObjectURL(new Blob([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0))], { type: "image/png" }));
  }));
  expect(control, "a blob: image is blocked under the product policy").toBe(0);
});

test("a note without icons shows no shelf, and icons registered from its settings popup appear on it", async ({ page }) => {
  await openApp(page, "note-1");
  await expect(page.locator("[data-note-items]")).toHaveCount(0);

  // The popup is another window: the picker's result reaches the note as `note://items`.
  const pickFromPopup = (folders: boolean) =>
    page.evaluate((folders) => (window as any).__TAURI_INTERNALS__.invoke("note_items_pick", { id: 1, folders }), folders);
  await pickFromPopup(false);
  await expect.poll(() => labels(page)).toEqual(["Editor"]);
  await pickFromPopup(true);
  await expect.poll(() => labels(page)).toEqual(["Editor", "Site"]);
  // Each icon is fetched once, by item id only.
  await expect(shelf(page).locator("img")).toHaveCount(2);
  expect(await calls(page, "note_item_icon")).toEqual([{ itemId: 1 }, { itemId: 2 }]);
  // The editor is still the note's main content.
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
});

test("the settings popup registers files and folders for its note", async ({ page }) => {
  await openApp(page, "notepanel-1");
  const files = page.getByRole("button", { name: "Add file icons", exact: true });
  const folders = page.getByRole("button", { name: "Add folder icons", exact: true });
  for (const tile of [files, folders]) await expect(tile).toHaveAttribute("title", /Registers files, folders and shortcuts/);
  await files.click();
  await expect.poll(() => calls(page, "note_items_pick")).toEqual([{ id: 1, folders: false }]);
  await folders.click();
  await expect.poll(() => calls(page, "note_items_pick")).toEqual([{ id: 1, folders: false }, { id: 1, folders: true }]);
  expect(await page.evaluate(() => (window as any).__mock.items.map((item: any) => item.label))).toEqual(["Editor", "Site"]);
  // The popup stays open, and a cancelled dialog is not an error.
  await page.evaluate(() => { (window as any).__mock.itemPick = "cancel"; });
  await files.click();
  await expect.poll(async () => (await calls(page, "note_items_pick")).length).toBe(3);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await calls(page, "note_panel_close")).toEqual([]);
});

test("clicking an icon opens it; the context menu reveals or removes it", async ({ page }) => {
  await openApp(page, "note-1", { items: [{ label: "Editor", path: "C:\\Tools\\Editor.lnk" }, { label: "Site", path: "C:\\Projects\\Site" }] });
  const editor = shelf(page).getByRole("listitem", { name: "Editor", exact: true });
  await expect(editor).toHaveAttribute("title", "C:\\Tools\\Editor.lnk");
  await editor.click();
  await expect.poll(() => calls(page, "note_item_open")).toEqual([{ itemId: 1 }]);

  await editor.click({ button: "right" });
  const menu = page.getByRole("menu");
  await menu.getByRole("menuitem", { name: "Show in folder", exact: true }).click();
  await expect.poll(() => calls(page, "note_item_reveal")).toEqual([{ itemId: 1 }]);
  await expect(menu).toHaveCount(0);

  await editor.click({ button: "right" });
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  expect(await calls(page, "note_item_remove")).toEqual([]);

  await editor.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Remove icon", exact: true }).click();
  await expect.poll(() => labels(page)).toEqual(["Site"]);

  // Keyboard: Delete removes the focused icon; an empty shelf disappears.
  await shelf(page).getByRole("listitem", { name: "Site", exact: true }).press("Delete");
  await expect(page.locator("[data-note-items]")).toHaveCount(0);
  expect(await calls(page, "note_item_remove")).toEqual([{ itemId: 1 }, { itemId: 2 }]);
});

test("a missing target is marked, cannot be opened from the menu, and reports why a click failed", async ({ page }) => {
  await openApp(page, "note-1", { items: [{ label: "Gone", path: "D:\\Old\\Gone.exe", missing: true }] });
  const gone = shelf(page).getByRole("listitem", { name: "Not found: Gone", exact: true });
  await expect(gone).toHaveAttribute("title", "Not found: D:\\Old\\Gone.exe");
  // No shell icon for a missing target: a plain file glyph stands in, with a warning mark.
  await expect(gone.locator("img")).toHaveCount(0);
  await expect(gone.locator('[data-icon="file"]')).toHaveCount(1);
  await expect(gone.locator('[data-icon="warning"]')).toBeVisible();
  await gone.click();
  await expect(page.getByRole("alert")).toContainText("can't be found");
  await gone.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Open", exact: true })).toBeDisabled();
  await expect(page.getByRole("menuitem", { name: "Show in folder", exact: true })).toBeDisabled();
  await expect(page.getByRole("menuitem", { name: "Remove icon", exact: true })).toBeEnabled();
});

test("icons are reordered by dragging and follow changes made elsewhere", async ({ page }) => {
  await openApp(page, "note-1", { items: [{ label: "One" }, { label: "Two" }, { label: "Three" }] });
  await expect.poll(() => labels(page)).toEqual(["One", "Two", "Three"]);
  await shelf(page).getByRole("listitem", { name: "Three", exact: true }).dragTo(shelf(page).getByRole("listitem", { name: "One", exact: true }));
  await expect.poll(() => calls(page, "note_item_move")).toEqual([{ itemId: 3, index: 0 }]);
  await expect.poll(() => labels(page)).toEqual(["Three", "One", "Two"]);

  // Another note's change is ignored; this note's change reloads the shelf.
  const reads = (await calls(page, "note_items_list")).length;
  await page.evaluate(() => (window as any).__mock.emit("note://items", { id: 2 }));
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.items.push({ id: 9, path: "C:\\New", label: "Dropped", missing: false });
    mock.emit("note://items", { id: 1 });
  });
  await expect.poll(() => labels(page)).toEqual(["Three", "One", "Two", "Dropped"]);
  expect((await calls(page, "note_items_list")).length).toBe(reads + 1);
});

test("dragging files over the note offers a drop strip that hands the files to the host", async ({ page }) => {
  await openApp(page, "note-1");
  await page.evaluate(() => {
    const posted: { message: string; count: number }[] = [];
    (window as any).__posted = posted;
    (window as any).chrome = { webview: { postMessageWithAdditionalObjects(message: string, objects: ArrayLike<unknown>) { posted.push({ message, count: objects.length }); } } };
  });
  const fileDrag = (type: string, selector: string) => page.evaluate(({ type, selector }) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["x"], "Editor.lnk"));
    transfer.items.add(new File(["y"], "notes.txt"));
    document.querySelector(selector)!.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
  }, { type, selector });

  await expect(page.locator("[data-note-items-drop]")).toHaveCount(0);
  await fileDrag("dragenter", "[data-note-surface]");
  const strip = page.locator("[data-note-items-drop]");
  await expect(strip).toHaveText("Drop here to add as icons");
  await fileDrag("drop", "[data-note-items-drop]");
  // The page passes the File objects along and never a path of its own.
  expect(await page.evaluate(() => (window as any).__posted)).toEqual([{ message: "pebblenote:item-drop", count: 2 }]);
  await expect(strip).toHaveCount(0);
  // The editor did not also take the drop as content.
  await expect(page.locator(".tiptap")).toHaveText("");

  // A text drag is not a file drag.
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.setData("text/plain", "hello");
    document.querySelector("[data-note-surface]")!.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await expect(strip).toHaveCount(0);
});

test("without the host bridge a drop explains how to add icons instead", async ({ page }) => {
  await openApp(page, "note-1");
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["x"], "Editor.lnk"));
    document.querySelector("[data-note-surface]")!.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await expect(page.locator("[data-note-items-drop]")).toBeVisible();
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["x"], "Editor.lnk"));
    document.querySelector("[data-note-items-drop]")!.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await expect(page.getByRole("alert")).toContainText("“Add file icons” in the note's Settings");
});

test("a full shelf reports the limit from the picker", async ({ page }) => {
  await openApp(page, "notepanel-1");
  await page.evaluate(() => { (window as any).__mock.itemPick = "full"; });
  await page.getByRole("button", { name: "Add file icons", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("up to 60 icons");
});
