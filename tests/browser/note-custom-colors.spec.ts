import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { heldCommands, holdCommand, noteSettingsButton, openApp, patchNote, releaseCommand } from "./mock";

// The paper colour is chosen in the note's settings popup (window `notepanel-1`); the note
// window (`note-1`) paints it when the change is announced.
const picker = (page: Page) => page.locator("[data-note-panel]").getByRole("group", { name: "Custom color", exact: true });
const hexInput = (group: ReturnType<typeof picker>) => group.getByRole("textbox", { name: "Custom color", exact: true });
const ownColor = (page: Page) => page.getByRole("button", { name: "Pick another color", exact: true });
const nativeColor = (page: Page) => page.evaluate(() => (window as any).__mock.appliedSurfaces.at(-1)?.color);
const savedNote = (page: Page) => page.evaluate(() => ({ ...(window as any).__mock.note }));
const colorPatches = (page: Page) => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_patch").map((call: any) => call.args));

async function applyColor(page: Page, color: string) {
  await hexInput(picker(page)).fill(color);
  await picker(page).getByRole("button", { name: "Apply", exact: true }).click();
  await expect(hexInput(picker(page))).toBeEnabled();
}

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
  test(`${theme}: arbitrary note colors reach the native surface and remain readable after reopening and in the library`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 360, height: 400 });
    await openApp(page, "note-1", { theme, note: { color: "#031523" } });
    await expect.poll(() => nativeColor(page)).toEqual([3, 21, 35]);
    const surface = page.locator("[data-note-surface]");
    const editor = page.locator(".tiptap");
    await editor.fill("Custom paper retains the note text.");
    await expect.poll(() => savedNote(page).then((note) => note.contentText)).toBe("Custom paper retains the note text.");
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    await expect(surface).toHaveCSS("background-color", "rgb(3, 21, 35)");
    await expect(editor).toHaveCSS("color", "rgb(255, 255, 255)");
    await expect(title).toHaveCSS("color", "rgb(255, 255, 255)");
    await title.hover();
    await expect(title).toHaveCSS("background-color", "rgb(33, 49, 61)");
    await expect(page.getByRole("button", { name: "Bold (Ctrl+B)", exact: true })).toHaveCSS("color", "rgb(255, 255, 255)");
    // The bar's own controls take the paper's ink as well.
    await expect(noteSettingsButton(page)).toHaveCSS("color", "rgb(255, 255, 255)");
    // A light colour picked in the popup turns the ink dark, and back again.
    await patchNote(page, { color: "#FFCC99" });
    await expect.poll(() => nativeColor(page)).toEqual([255, 204, 153]);
    await expect(editor).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(title).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(noteSettingsButton(page)).toHaveCSS("color", "rgb(0, 0, 0)");
    await patchNote(page, { color: "#031523" });
    const note = await savedNote(page);
    await openApp(page, "note-1", { theme, note });
    await expect.poll(() => nativeColor(page)).toEqual([3, 21, 35]);
    await expect(editor).toHaveText("Custom paper retains the note text.");
    if (theme === "fluent") await page.screenshot({ path: testInfo.outputPath("custom-dark-note.png") });

    // The popup opens on the note's own colour and applies another one.
    await page.setViewportSize({ width: 332, height: 600 });
    await openApp(page, "notepanel-1", { theme, note });
    await expect(ownColor(page)).toHaveAttribute("aria-pressed", "true");
    await expect(ownColor(page)).toHaveCSS("background-color", "rgb(3, 21, 35)");
    await ownColor(page).click();
    await expect(hexInput(picker(page))).toHaveValue("#031523");
    // The field is written in the window's ink, not in the ink of the paper it edits.
    const ink = await page.locator("[data-note-panel]").evaluate((panel) => getComputedStyle(panel).color);
    await expect(picker(page)).toHaveCSS("color", ink);
    await expect(hexInput(picker(page))).toHaveCSS("color", ink);
    await applyColor(page, "#fc9");
    await expect(hexInput(picker(page))).toHaveValue("#FFCC99");
    expect((await savedNote(page)).color).toBe("#FFCC99");
    await expect(ownColor(page)).toHaveCSS("background-color", "rgb(255, 204, 153)");
    await expect(picker(page)).toHaveCSS("color", ink);
    if (theme === "fluent") await page.screenshot({ path: testInfo.outputPath("custom-color-popup.png") });

    await page.setViewportSize({ width: 900, height: 640 });
    await openApp(page, "library", { theme, note: { ...note, bgOpacity: 0 } });
    const card = page.getByRole("article");
    await expect(card).toHaveCSS("background-color", "rgb(3, 21, 35)");
    await expect(card).toHaveCSS("border-top-color", "rgb(3, 21, 35)");
    await expect(card).toHaveCSS("color", "rgb(255, 255, 255)");
    await expect(card).toContainText("Custom paper retains the note text.");
    await writeFile(testInfo.outputPath("restored-note.json"), JSON.stringify(note, null, 2));
  });
}

test("all six presets can replace a custom color without leaking custom foreground overrides", async ({ page }) => {
  const presets = [["Yellow", "yellow"], ["Blue", "blue"], ["Pink", "pink"], ["Green", "green"], ["Purple", "purple"], ["Gray", "gray"]];
  await openApp(page, "notepanel-1", { note: { color: "#031523" } });
  await expect(ownColor(page)).toHaveAttribute("aria-pressed", "true");
  for (const [name, id] of presets) {
    const button = page.getByRole("button", { name, exact: true });
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(button).toBeEnabled();
    expect((await savedNote(page)).color).toBe(id);
    // The "another colour" swatch goes back to an empty "+".
    await expect(ownColor(page)).toHaveAttribute("aria-pressed", "false");
    await expect(ownColor(page)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  }
  expect(await colorPatches(page)).toEqual(presets.map(([, id]) => ({ id: 1, patch: { color: id } })));

  await openApp(page, "note-1", { note: { color: "#031523" } });
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveCSS("color", "rgb(255, 255, 255)");
  for (const [, id] of presets) {
    await patchNote(page, { color: id });
    await expect.poll(() => page.locator("[data-note-surface]").evaluate((el: HTMLElement) => ({
      paper: el.style.getPropertyValue("--note-bg"), foreground: el.style.getPropertyValue("--note-text"), bar: el.style.getPropertyValue("--note-bar-text"),
    }))).toEqual({ paper: `var(--note-${id})`, foreground: "", bar: "" });
    await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveCSS("color", "rgb(0, 0, 0)");
    const paper = await page.locator("[data-note-surface]").evaluate((el) => getComputedStyle(el).backgroundColor.match(/\d+/g)!.map(Number));
    await expect.poll(() => nativeColor(page)).toEqual(paper);
  }
});

test("invalid and failed custom colors preserve the draft, and a pending colour cannot be sent twice", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { color: "blue" } });
  await page.evaluate(() => {
    const target = window as any;
    target.__failColor = true;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any = {}) => {
      if (cmd === "note_patch" && args.patch.color && target.__failColor) throw new Error("injected_color_error");
      return invoke(cmd, args);
    };
  });
  await ownColor(page).click();
  const apply = picker(page).getByRole("button", { name: "Apply", exact: true });
  await hexInput(picker(page)).fill("orange");
  await expect(hexInput(picker(page))).toHaveAttribute("aria-invalid", "true");
  await expect(hexInput(picker(page))).toHaveAccessibleDescription(/#RRGGBB/);
  await expect(apply).toBeDisabled();
  expect((await savedNote(page)).color).toBe("blue");
  await applyColor(page, "#2468ac");
  await expect(picker(page).getByRole("alert")).toContainText("injected_color_error");
  await expect(hexInput(picker(page))).toHaveValue("#2468ac");
  expect((await savedNote(page)).color).toBe("blue");
  await expect(page.getByRole("button", { name: "Blue", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => { (window as any).__failColor = false; });
  await holdCommand(page, "note_patch");
  await apply.click();
  await expect.poll(() => heldCommands(page, "note_patch")).toBe(1);
  await expect(hexInput(picker(page))).toBeDisabled();
  await expect(apply).toBeDisabled();
  await expect(picker(page)).toHaveAttribute("aria-busy", "true");
  await apply.dispatchEvent("click");
  expect(await heldCommands(page, "note_patch")).toBe(1);
  await releaseCommand(page, "note_patch");
  await expect(hexInput(picker(page))).toBeEnabled();
  await expect(hexInput(picker(page))).toHaveValue("#2468AC");
  await expect(picker(page).getByRole("alert")).toHaveCount(0);
  expect(await colorPatches(page)).toEqual([{ id: 1, patch: { color: "#2468AC" } }]);
  await expect(ownColor(page)).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Blue", exact: true })).toHaveAttribute("aria-pressed", "false");

  await openApp(page, "note-1", { note: { color: "blue" } });
  await patchNote(page, { color: "#2468AC" });
  await expect.poll(() => nativeColor(page)).toEqual([36, 104, 172]);
});

test("custom paper colors preserve image settings and opacity while live bulk updates refresh the note", async ({ page }) => {
  const hash = "a".repeat(64);
  const note = { color: "yellow", bgOpacity: 50, bgHash: hash, bgChoices: [hash], bgTint: 0, bgPos: 27, bgBlur: false };
  const kept = { opacity: 50, hash, choices: [hash], tint: 0, pos: 27, blur: false };
  const image = (saved: any) => ({ opacity: saved.bgOpacity, hash: saved.bgHash, choices: saved.bgChoices, tint: saved.bgTint, pos: saved.bgPos, blur: saved.bgBlur });
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#08c8f0"/></svg>' }));

  // The popup sends the colour and nothing else.
  await openApp(page, "notepanel-1", { note });
  await ownColor(page).click();
  await applyColor(page, "#123456");
  expect(await colorPatches(page)).toEqual([{ id: 1, patch: { color: "#123456" } }]);
  expect(image(await savedNote(page))).toEqual(kept);
  await expect(page.getByRole("slider", { name: "Paper strength", exact: true })).toHaveValue("0");
  // The existing native bulk command emits note://changed; use that same IPC in
  // the fixture to verify the open popup receives custom color metadata.
  await page.evaluate(async () => {
    await (window as any).__TAURI_INTERNALS__.invoke("notes_apply_color_all", { color: "#DDEEFF" });
  });
  await expect(hexInput(picker(page))).toHaveValue("#DDEEFF");
  await expect(ownColor(page)).toHaveCSS("background-color", "rgb(221, 238, 255)");
  expect(image(await savedNote(page))).toEqual(kept);

  // The note window keeps its image layers through both colour changes.
  await openApp(page, "note-1", { note });
  const paper = () => page.locator("[data-note-surface]").evaluate((el: HTMLElement) => el.style.getPropertyValue("--note-bg"));
  await patchNote(page, { color: "#123456" });
  await expect.poll(paper).toBe("#123456");
  expect(await nativeColor(page)).toBeNull();
  await expect(page.locator('[class*="_bgPaper_"]')).toHaveCSS("opacity", "0.5");
  await expect(page.locator('[class*="_bgPaper_"]')).toHaveCSS("background-color", "rgb(18, 52, 86)");
  await expect(page.locator('[class*="_bgImage_"]')).toHaveCSS("opacity", "1");
  await expect(page.locator('[class*="_bgImage_"]')).toHaveCSS("background-position", "50% 27%");
  await expect(page.locator('[class*="_bgTint_"]')).toHaveCSS("opacity", "0");
  await page.evaluate(async () => {
    await (window as any).__TAURI_INTERNALS__.invoke("notes_apply_color_all", { color: "#DDEEFF" });
  });
  await expect.poll(paper).toBe("#DDEEFF");
  await expect(page.locator('[class*="_bgPaper_"]')).toHaveCSS("opacity", "0.5");
  expect(image(await savedNote(page))).toEqual(kept);
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.note.bgOpacity = 100;
    mock.emit("note://changed", { id: 1 });
  });
  await expect.poll(() => nativeColor(page)).toEqual([221, 238, 255]);
});

test("custom text color preserves selection through focused input and applies to the whole note only with an empty selection", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 360 });
  await openApp(page, "note-1", { fontSize: 20, note: { color: "#031523" }, save: "hold", emitNoteSaveEvents: true });
  const editor = page.locator(".tiptap");
  await editor.fill("Before target after");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSaves.length)).toBeGreaterThan(0);
  await editor.press("Control+Home");
  for (let i = 0; i < 7; i++) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < 6; i++) await page.keyboard.press("Shift+ArrowRight");
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("target");
  const colorButton = page.getByRole("button", { name: "Text color / Highlight", exact: true });
  await colorButton.click();
  const popup = page.locator("#note-toolbar-color");
  const custom = popup.getByRole("group", { name: "Custom color", exact: true });
  await custom.getByRole("textbox", { name: "Custom color", exact: true }).fill("#13579b");
  await expect(custom.getByRole("textbox", { name: "Custom color", exact: true })).toBeFocused();
  const beforeReads = await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_get").length);
  await page.evaluate(() => (window as any).__mock.releaseSaves());
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_get").length)).toBeGreaterThan(beforeReads);
  await expect(custom.getByRole("textbox", { name: "Custom color", exact: true })).toBeFocused();
  await expect(custom.getByRole("textbox", { name: "Custom color", exact: true })).toHaveValue("#13579b");
  expect(await custom.locator('input[type="color"]').evaluate((input) => {
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  })).toBe(false);
  await expect(custom.getByRole("button", { name: "Apply", exact: true })).toHaveCSS("color", "rgb(27, 27, 31)");
  const box = (await popup.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(box.y).toBeGreaterThanOrEqual(0);
  await page.screenshot({ path: testInfo.outputPath("custom-text-color-small-note.png") });
  await custom.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(editor.locator("span")).toHaveText("target");
  await expect(editor.locator("span")).toHaveCSS("color", "rgb(19, 87, 155)");
  await expect.poll(() => savedNote(page).then((note) => note.doc)).toContain("#13579B");
  await editor.press("Control+Home");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
  await colorButton.click();
  await custom.getByRole("textbox", { name: "Custom color", exact: true }).fill("#654321");
  await custom.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(editor.locator("span")).toHaveText("Before target after");
  await expect(editor.locator("span")).toHaveCSS("color", "rgb(101, 67, 33)");
  await page.keyboard.type("X");
  await expect(editor).toHaveText("BefXore target after");
  await expect.poll(() => savedNote(page).then((note) => note.contentText)).toBe("BefXore target after");

  // Pasted HTML can persist CSS rgb() rather than HEX. Merely opening the picker
  // must show that existing color without silently rewriting the note document.
  const rgbDoc = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [
    { type: "text", text: "Existing RGB color", marks: [{ type: "textStyle", attrs: { color: "rgb(12, 34, 56)" } }] },
  ] }] });
  await openApp(page, "note-1", { note: { doc: rgbDoc, contentText: "Existing RGB color", color: "#FFFFFF" } });
  await editor.press("Control+Home");
  await colorButton.click();
  await expect(custom.getByRole("textbox", { name: "Custom color", exact: true })).toHaveValue("#0C2238");
  await expect(custom.locator('input[type="color"]')).toHaveValue("#0c2238");
  expect((await savedNote(page)).doc).toBe(rgbDoc);
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_save"))).toHaveLength(0);
});

test("the text colour menu leaves out what would vanish into plain paper", async ({ page }) => {
  const white = page.getByRole("button", { name: "Text color: White", exact: true });
  const black = page.getByRole("button", { name: "Text color: Black", exact: true });
  const openColors = () => page.getByRole("button", { name: "Text color / Highlight", exact: true }).click();

  await openApp(page, "note-1");
  await openColors();
  await expect(black).toBeVisible();
  await expect(white).toHaveCount(0);

  // On a dark paper of one's own it is black that would vanish.
  await openApp(page, "note-1", { note: { color: "#031523" } });
  await openColors();
  await expect(white).toBeVisible();
  await expect(black).toHaveCount(0);

  // Text that already is white keeps its swatch, so it still shows as chosen.
  const doc = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Pale", marks: [{ type: "textStyle", attrs: { color: "#ffffff" } }] }] }] });
  await openApp(page, "note-1", { note: { doc, contentText: "Pale" } });
  await page.locator(".tiptap").press("Control+End");
  await openColors();
  await expect(white).toHaveAttribute("aria-pressed", "true");

  // Over a background image the paper colour is not what is behind the text.
  await openApp(page, "note-1", { note: { bgHash: "a".repeat(64) } });
  await openColors();
  await expect(white).toBeVisible();
});
