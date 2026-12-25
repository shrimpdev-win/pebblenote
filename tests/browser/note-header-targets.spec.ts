import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { noteLibraryButton, noteLockButton, noteSettingsButton, openApp, patchNote } from "./mock";

const settingsName = "Settings for this note (colour, background, placement)";
const hideName = "Hide (you can reopen it from the library)";
const lockName = "Lock editing";
const libraryName = "Open the note library (all notes, hidden notes)";
const calls = (page: Page, cmd: string) =>
  page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd).map((call: any) => call.args), cmd);
const noteBar = (page: Page) => page.locator("[data-note-surface] > [data-tauri-drag-region]");
const noteTitle = (page: Page) => page.getByRole("textbox", { name: "Title", exact: true });

/** The bar's parts in CSS px (the 13px design size), whatever the text size. */
function measureBar(page: Page) {
  return noteBar(page).evaluate((el) => {
    const zoom = Number(document.documentElement.style.zoom || 1);
    const box = (node: Element) => { const r = node.getBoundingClientRect(); return { x: r.x / zoom, y: r.y / zoom, width: r.width / zoom, height: r.height / zoom, right: r.right / zoom }; };
    const buttons = [...el.querySelectorAll("button")].filter((button) => button.getClientRects().length > 0)
      .map((button) => ({ name: button.getAttribute("aria-label"), text: [...button.querySelectorAll("span")].filter((span) => span.getClientRects().length > 0).map((span) => span.textContent).join(""), ...box(button) }));
    const spacer = el.querySelector(":scope > span[data-tauri-drag-region]:not([data-note-place])")!;
    const chip = el.querySelector("[data-note-place]");
    const center = spacer.getBoundingClientRect();
    return {
      bar: box(el), buttons, drag: box(spacer), title: box(el.querySelector("input")!), chip: chip ? box(chip) : null,
      window: window.innerWidth / zoom,
      // What a press in the middle of the free strip lands on.
      dragHit: document.elementFromPoint(center.x + center.width / 2, center.y + center.height / 2) === spacer,
    };
  });
}

const samples = [
  { width: 260, height: 240, fontSize: 13, compact: false, library: true, chip: true },
  // 169px of bar: the title keeps the room, and the library is opened from the Settings popup.
  { width: 260, height: 240, fontSize: 20, compact: true, library: false, chip: true },
  { width: 200, height: 160, fontSize: 13, compact: true, library: true, chip: true },
  { width: 200, height: 160, fontSize: 20, compact: true, library: false, chip: false },
];

for (const sample of samples) test(`${sample.width}px font ${sample.fontSize}: title, drag strip, Settings and Hide remain usable`, async ({ browser }, testInfo) => {
  const context = await browser.newContext({ viewport: { width: sample.width, height: sample.height } });
  try {
    const page = await context.newPage();
    await openApp(page, "note-1", { fontSize: sample.fontSize, note: { title: "Initial title" } });
    const title = noteTitle(page);
    const checkBar = async (place: "normal" | "top" | "desk") => {
      const measure = await measureBar(page);
      expect(measure.bar.height, place).toBeCloseTo(32, 1);
      expect(measure.drag.width, place).toBeGreaterThanOrEqual(23.98);
      expect(measure.dragHit, place).toBe(true);
      expect(measure.title.width, place).toBeGreaterThanOrEqual(23.98);
      expect(measure.title.height, place).toBeGreaterThanOrEqual(23.98);
      expect(measure.buttons.map((button) => button.name), place).toEqual(sample.library ? [lockName, libraryName, settingsName, hideName] : [lockName, settingsName, hideName]);
      for (const button of measure.buttons) {
        expect(button.width, `${place}: ${button.name}`).toBeGreaterThanOrEqual(23.98);
        expect(button.height, `${place}: ${button.name}`).toBeGreaterThanOrEqual(23.98);
        // Nothing is pushed out of the window, with or without a status chip.
        expect(button.x, `${place}: ${button.name}`).toBeGreaterThanOrEqual(0);
        expect(button.right, `${place}: ${button.name}`).toBeLessThanOrEqual(measure.window + 0.02);
      }
      const [settings, hide] = measure.buttons.slice(-2);
      expect(hide.x + hide.width / 2 - settings.x - settings.width / 2, place).toBeGreaterThanOrEqual(23.98);
      if (sample.library) {
        // The library button is an icon of its own, a full target away from Settings.
        const library = measure.buttons[1];
        expect(library.width, place).toBeCloseTo(24, 1);
        expect(library.text, place).toBe("");
        expect(settings.x + settings.width / 2 - library.x - library.width / 2, place).toBeGreaterThanOrEqual(23.98);
      }
      // A narrow note keeps the gear and drops the word; the name stays on the button.
      // A status chip on a 260px note takes the word's place as well.
      const compact = sample.compact || place !== "normal";
      expect(settings.text, place).toBe(compact ? "" : "Settings");
      if (compact) expect(settings.width, place).toBeCloseTo(24, 1);
      else expect(settings.width, place).toBeGreaterThan(40);
      // The smallest note at the largest text has no room for the chip.
      expect(Boolean(measure.chip?.width), place).toBe(place !== "normal" && sample.chip);
      if (measure.chip?.width) {
        expect(measure.chip.x, place).toBeGreaterThanOrEqual(measure.drag.right - 0.02);
        expect(measure.chip.right, place).toBeLessThanOrEqual(measure.buttons[0].x + 0.02);
      }
      return measure;
    };
    const measure = await checkBar("normal");
    await title.fill("Edited narrow title");
    await expect.poll(() => page.evaluate(() => (window as any).__mock.note.title)).toBe("Edited narrow title");
    await page.screenshot({ path: testInfo.outputPath("header.png") });

    // The status chip takes room from the title, never from the buttons or the drag strip.
    await patchNote(page, { alwaysOnTop: true });
    await expect(page.locator('[data-note-place="top"]')).toBeVisible({ visible: sample.chip });
    await expect(page.locator('[data-note-place="top"]')).toHaveCount(1);
    const onTop = await checkBar("top");
    await page.evaluate(() => (window as any).__TAURI_INTERNALS__.invoke("note_desk_attach", { id: 1 }));
    await expect(page.locator('[data-note-place="desk"]')).toHaveCount(1);
    await expect(page.locator('[data-note-place="desk"]')).toBeVisible({ visible: sample.chip });
    const onDesk = await checkBar("desk");
    await page.screenshot({ path: testInfo.outputPath("header-chip.png") });
    await writeFile(testInfo.outputPath("header-measurements.json"), JSON.stringify({ sample, measure, onTop, onDesk }, null, 2));

    // Keyboard: title, the lock, the library (where it is drawn), Settings, Hide, in that order; the chip is not a stop.
    const settings = page.getByRole("button", { name: settingsName, exact: true });
    const hide = page.getByRole("button", { name: hideName, exact: true });
    await title.focus();
    await page.keyboard.press("Tab");
    await expect(noteLockButton(page)).toBeFocused();
    await page.keyboard.press("Tab");
    if (sample.library) {
      await expect(noteLibraryButton(page)).toBeFocused();
      await page.keyboard.press("Tab");
    } else await expect(noteLibraryButton(page)).toBeHidden();
    await expect(settings).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(settings).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Space");
    await expect(settings).toHaveAttribute("aria-expanded", "false");
    expect(await calls(page, "note_panel_toggle")).toEqual([{ id: 1, open: true }, { id: 1, open: false }]);
    await page.keyboard.press("Tab");
    await expect(hide).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => calls(page, "note_hide")).toEqual([{ id: 1 }]);
    await expect.poll(() => calls(page, "note_flush_ack").then((acks) => acks.at(-1)?.success)).toBe(true);
    expect(await page.evaluate(() => (window as any).__mock.note.title)).toBe("Edited narrow title");
  } finally { await context.close(); }
});

test("the Settings button opens and closes the popup with an explicit intent, by mouse and by keyboard", async ({ page }) => {
  await openApp(page, "note-1");
  const settings = noteSettingsButton(page);
  await expect(settings).toHaveAttribute("title", settingsName);
  await expect(settings).toHaveAttribute("aria-haspopup", "dialog");
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  await expect(settings).toHaveText("Settings");
  await expect(settings.locator('[data-window-control-icon="settings"]')).toHaveCount(1);
  await settings.click();
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  await settings.click();
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  await settings.press("Enter");
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  await settings.press("Space");
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  expect(await calls(page, "note_panel_toggle")).toEqual([
    { id: 1, open: true }, { id: 1, open: false }, { id: 1, open: true }, { id: 1, open: false },
  ]);
  // Opening the popup is not a change to the note.
  expect(await calls(page, "note_patch")).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a press that takes the focus from the open popup closes it and does not open it again", async ({ page }) => {
  await openApp(page, "note-1");
  const settings = noteSettingsButton(page);
  await settings.click();
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  const box = (await settings.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  // The popup lost the focus to this press and closed itself before the click arrives.
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.panelOpen = false;
    mock.emit("notepanel://state", { id: 1, open: false });
  });
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  await page.mouse.up();
  await expect.poll(() => calls(page, "note_panel_toggle")).toEqual([{ id: 1, open: true }, { id: 1, open: false }]);
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  // The next press opens it as usual.
  await settings.click();
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  expect((await calls(page, "note_panel_toggle")).at(-1)).toEqual({ id: 1, open: true });
});

test("the Settings button follows the popup's own state, and a popup that fails to open is reported", async ({ page }) => {
  await openApp(page, "note-1");
  const settings = noteSettingsButton(page);
  const state = (id: number, open: boolean) => page.evaluate(([id, open]) => (window as any).__mock.emit("notepanel://state", { id, open }), [id, open] as const);
  // Another note's popup is not this note's business.
  await state(2, true);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  await state(1, true);
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  // Closed from inside the popup (Escape, its Close button, Hide).
  await state(1, false);
  await expect(settings).toHaveAttribute("aria-expanded", "false");

  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === "note_panel_toggle") throw new Error("injected_panel_error");
      return invoke(cmd, args);
    };
  });
  await settings.click();
  await expect(page.getByRole("alert")).toContainText("injected_panel_error");
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  await expect(settings).toBeEnabled();
});

test("the library button opens the note library and leaves the note as it is", async ({ page }) => {
  await page.setViewportSize({ width: 260, height: 240 });
  await openApp(page, "note-1", { note: { title: "Where are my notes" } });
  const library = noteLibraryButton(page);
  await expect(library).toHaveAttribute("title", libraryName);
  await expect(library.locator('[data-window-control-icon="library"]')).toHaveCount(1);
  await library.click();
  await expect.poll(() => calls(page, "open_panel")).toEqual([{ panel: "library" }]);
  // Nothing happens to the note: it is not hidden, and its settings popup is not opened.
  expect(await calls(page, "note_hide")).toEqual([]);
  expect(await calls(page, "note_panel_toggle")).toEqual([]);
  await expect(noteSettingsButton(page)).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await library.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => calls(page, "open_panel")).toEqual([{ panel: "library" }, { panel: "library" }]);
  // The narrowest notes keep Settings and Hide; the library is still in the Settings popup.
  await page.setViewportSize({ width: 160, height: 160 });
  await expect(library).toBeHidden();
  await expect(noteSettingsButton(page)).toBeVisible();
});

test("the bar stays visible while the popup is open, and fades again once it has closed", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 400 });
  await openApp(page, "note-1", { note: { title: "Visible while the popup is open" } });
  const surface = page.locator("[data-note-surface]");
  const leave = async () => {
    await page.mouse.move(-10, -10);
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      window.dispatchEvent(new Event("blur"));
    });
  };
  await leave();
  await expect(surface).toHaveClass(/inactive/);
  await expect(noteBar(page)).toHaveCSS("opacity", "0");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await noteSettingsButton(page).click();
  await expect(noteSettingsButton(page)).toHaveAttribute("aria-expanded", "true");
  // The popup is another window: it takes the focus, and the pointer moves over to it.
  await leave();
  await expect(surface).not.toHaveClass(/inactive/);
  await expect(noteBar(page)).toHaveCSS("opacity", "1");
  expect(await surface.evaluate((el) => el.matches(":hover, :focus-within"))).toBe(false);
  await page.evaluate(() => (window as any).__mock.emit("notepanel://state", { id: 1, open: false }));
  await expect(surface).toHaveClass(/inactive/);
  await expect(noteBar(page)).toHaveCSS("opacity", "0");
});

test("a chip names what is switched on for the note, and is not a control", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 400 });
  await openApp(page, "note-1", { note: { title: "Chip" } });
  const chip = page.locator("[data-note-place]");
  await expect(chip).toHaveCount(0);
  await patchNote(page, { alwaysOnTop: true });
  await expect(chip).toHaveAttribute("data-note-place", "top");
  await expect(chip).toHaveText("On top");
  await expect(chip.locator('[data-window-control-icon="top"]')).toHaveCount(1);
  await expect(chip).toHaveAttribute("title", "Stays visible above your other windows.");
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.invoke("note_desk_attach", { id: 1 }));
  await expect(chip).toHaveAttribute("data-note-place", "desk");
  await expect(chip).toHaveText("Desktop");
  await expect(chip.locator('[data-window-control-icon="magnet"]')).toHaveCount(1);
  await expect(chip).toHaveAttribute("title", /behind your other windows/);
  await expect(chip).toHaveCount(1);
  // It shows a state; pressing it drags the note like the rest of the bar.
  expect(await chip.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      tag: el.tagName, role: el.getAttribute("role"), tabIndex: el.tabIndex, controls: el.querySelectorAll("button, a, input, [tabindex]").length,
      drag: el.hasAttribute("data-tauri-drag-region"), hit: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === el,
    };
  })).toEqual({ tag: "SPAN", role: null, tabIndex: -1, controls: 0, drag: true, hit: true });
  await noteTitle(page).focus();
  await page.keyboard.press("Tab");
  await expect(noteLockButton(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(noteLibraryButton(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(noteSettingsButton(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: hideName, exact: true })).toBeFocused();
  expect(await calls(page, "note_flush_ack")).toEqual([]);
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");

  // A narrow note keeps the icon and drops the word; the tooltip still says what it is.
  await page.setViewportSize({ width: 280, height: 240 });
  await expect(chip.locator("span")).toBeHidden();
  await expect(chip.locator("svg")).toBeVisible();
  await expect(chip).toHaveAttribute("title", /behind your other windows/);
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.invoke("note_desk_detach", { id: 1 }));
  await expect(chip).toHaveCount(0);
});

for (const [name, value] of [["an empty title", ""], ["a short title", "Todo"]]) {
  test(`with ${name} most of the bar is free for dragging the note`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 400 });
    await openApp(page, "note-1", { note: { title: value } });
    await expect(noteTitle(page)).toHaveValue(value);
    const measure = await measureBar(page);
    // The title field is as wide as its text (or its placeholder), not as wide as the bar.
    // With the lock and library buttons beside Settings the free strip is no longer over half of a 360px bar
    // (about 37% in English with the placeholder), but it is still the widest part of it.
    expect(measure.drag.width).toBeGreaterThan(measure.bar.width * 0.35);
    for (const part of [measure.title, ...measure.buttons]) expect(measure.drag.width).toBeGreaterThan(part.width);
    expect(measure.title.width).toBeLessThan(90);
    expect(measure.title.width).toBeGreaterThanOrEqual(40);
    expect(measure.dragHit).toBe(true);
    // Nothing of the title is cut off: the field grows with what is typed.
    await noteTitle(page).fill("Shopping for the weekend");
    const typed = await measureBar(page);
    expect(typed.title.width).toBeGreaterThan(measure.title.width + 60);
    expect(await noteTitle(page).evaluate((input: HTMLInputElement) => input.scrollWidth <= input.clientWidth + 1)).toBe(true);
    expect(typed.drag.width).toBeGreaterThanOrEqual(23.98);
    expect(typed.dragHit).toBe(true);
    await noteTitle(page).fill("");
    await expect.poll(async () => (await measureBar(page)).drag.width).toBeGreaterThan(measure.bar.width * 0.35);
  });
}

test("a long title still leaves a strip to drag, at every size and with a status chip", async ({ page }) => {
  const long = "A very long note title 제목이 아주 긴 메모 ".repeat(4).slice(0, 100);
  await openApp(page, "note-1", { note: { title: long, alwaysOnTop: true } });
  await expect(noteTitle(page)).toHaveValue(long);
  for (const fontSize of [13, 20]) {
    await page.evaluate((fontSize) => {
      const mock = (window as any).__mock;
      mock.settings.fontSize = fontSize;
      mock.emit("settings://changed", { ...mock.settings });
    }, fontSize);
    await expect.poll(() => page.evaluate(() => Number(document.documentElement.style.zoom || 1))).toBeCloseTo(fontSize / 13, 5);
    for (const viewport of [{ width: 200, height: 160 }, { width: 360, height: 400 }, { width: 640, height: 400 }]) {
      await page.setViewportSize(viewport);
      const measure = await measureBar(page);
      const where = `${viewport.width}px at ${fontSize}px text`;
      expect(measure.drag.width, where).toBeGreaterThanOrEqual(23.98);
      expect(measure.dragHit, where).toBe(true);
      expect(measure.title.width, where).toBeGreaterThanOrEqual(23.98);
      expect(measure.chip, where).not.toBeNull();
      expect(measure.buttons.at(-1)!.right, where).toBeLessThanOrEqual(measure.window + 0.02);
      expect(measure.buttons.every((button) => button.width >= 23.98 && button.height >= 23.98), where).toBe(true);
    }
  }
});

test("typing a title longer than the bar scrolls the text inside the field, and it reads from its start afterwards", async ({ page }) => {
  await page.setViewportSize({ width: 260, height: 240 });
  await openApp(page, "note-1");
  const title = noteTitle(page);
  const text = "A title that is clearly longer than this narrow note";
  await title.click();
  await page.keyboard.type(text);
  // The field stays exactly in its box; only its own text moves under the caret.
  const placed = () => title.evaluate((input: HTMLInputElement) => {
    const box = input.parentElement!, inner = input.getBoundingClientRect(), outer = box.getBoundingClientRect();
    return { boxScroll: box.scrollLeft, left: Math.round(inner.left - outer.left), right: Math.round(inner.right - outer.right), inWindow: inner.left >= 0 && inner.right <= window.innerWidth };
  });
  expect(await placed()).toEqual({ boxScroll: 0, left: 0, right: 0, inWindow: true });
  expect(await title.evaluate((input: HTMLInputElement) => input.scrollLeft)).toBeGreaterThan(0);
  await page.locator(".tiptap").click();
  expect(await placed()).toEqual({ boxScroll: 0, left: 0, right: 0, inWindow: true });
  expect(await title.evaluate((input: HTMLInputElement) => input.scrollLeft)).toBe(0);
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.title)).toBe(text);
  expect((await measureBar(page)).drag.width).toBeGreaterThanOrEqual(23.98);
});

test("the drag hint is shown only while magnetic snapping is on", async ({ page }) => {
  await openApp(page, "note-1", { settings: { noteSnap: false } });
  const bar = noteBar(page);
  await expect.poll(() => bar.getAttribute("title")).toBeNull();
  // The controls keep their own tooltips.
  await expect(noteSettingsButton(page)).toHaveAttribute("title", settingsName);
  const snap = (on: boolean) => page.evaluate((on) => {
    const mock = (window as any).__mock;
    mock.settings.noteSnap = on;
    mock.emit("settings://changed", { ...mock.settings });
  }, on);
  await snap(true);
  await expect(bar).toHaveAttribute("title", /Hold Alt/);
  await snap(false);
  await expect.poll(() => bar.getAttribute("title")).toBeNull();
});

test("formatting color swatches meet the 24px spacing exception", async ({ page }) => {
  await page.setViewportSize({ width: 200, height: 160 });
  await openApp(page, "note-1");
  await page.getByRole("button", { name: "Text color / Highlight", exact: true }).click();
  const swatches = page.locator("#note-toolbar-color button[title]");
  const centers = await swatches.evaluateAll(buttons => buttons.map(button => {
    const r = button.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }));
  expect(centers.length).toBeGreaterThan(2);
  for (let i = 0; i < centers.length; i++) for (let j = i + 1; j < centers.length; j++) {
    expect(Math.hypot(centers[i].x - centers[j].x, centers[i].y - centers[j].y)).toBeGreaterThanOrEqual(24);
  }
});
