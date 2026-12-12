import { expect, test, type Page } from "@playwright/test";
import { applyPanel, applyToExisting, heldCommands, holdCommand, openApp, openPanelMore, patchNote, releaseCommand } from "./mock";

const hash = "a".repeat(64);
const text = "Opaque text remains visible.";
// The paper is adjusted in the note's settings popup (window `notepanel-1`): one slider,
// which is the paper's own opacity without a background image and the paper tint over one.
// The note window (`note-1`) only paints what the saved note says.
const paperStrength = (page: Page) => page.getByRole("slider", { name: "Paper strength", exact: true });
const textOnly = (page: Page) => page.getByRole("switch", { name: "Show text only", exact: true });
const savedNote = (page: Page) => page.evaluate(() => ({ ...(window as any).__mock.note }));
const paperPatches = (page: Page) => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_patch").map((call: any) => call.args.patch));
/** What the note window currently paints as paper opacity, read from the DOM. */
const paintedOpacity = (page: Page) => page.locator("[data-note-surface]").evaluate((surface) => {
  const paper = surface.querySelector('[class*="_bgPaper_"]');
  if (paper) return Math.round(Number(getComputedStyle(paper).opacity) * 100);
  return /_clearSurface_/.test(surface.className) ? 0 : 100;
});
const defaultOpacity = (page: Page) => page.getByRole("slider", { name: "Default background color opacity", exact: true });

async function setOpacity(slider: ReturnType<typeof defaultOpacity>, value: number) {
  await slider.fill(String(value));
  await slider.press("Tab");
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveValue(String(value));
  await expect(slider).toHaveAttribute("aria-valuetext", `${value}%`);
  await expect(slider.locator("xpath=..").locator("output")).toHaveText(`${value}%`);
}

async function setPaper(page: Page, value: number) {
  const slider = paperStrength(page);
  await slider.fill(String(value));
  await slider.press("Tab");
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveValue(String(value));
  await expect(slider).toHaveAttribute("aria-valuetext", `${value}%`);
  await expect(slider.locator("xpath=../..").locator("output")).toHaveText(`${value}%`);
}

async function surfacePixels(page: Page) {
  // The bar eases between its colours; measure only once it has arrived.
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))));
  const bounds = await page.locator(".tiptap").evaluate((editor) => {
    const body = editor.parentElement!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(editor.querySelector("p")!);
    const ink = range.getBoundingClientRect();
    const opacityChain = [];
    for (let node: Element | null = editor; node; node = node.parentElement) {
      opacityChain.push(getComputedStyle(node).opacity);
    }
    const note = editor.parentElement!.parentElement!;
    const textStyle = getComputedStyle(editor);
    const chrome = ["[data-tauri-drag-region]", '[class*="_toolbar_"]'].map((selector) => {
      const style = getComputedStyle(note.querySelector(selector)!);
      return { color: style.color, background: style.backgroundColor, border: style.borderColor };
    });
    return {
      body: { x: body.x, y: body.y, width: body.width, height: body.height },
      ink: { x: ink.x, y: ink.y, width: ink.width, height: ink.height },
      opacityChain,
      textStyle: { color: textStyle.color, textShadow: textStyle.textShadow, opacity: textStyle.opacity },
      chrome,
    };
  });
  const png = await page.screenshot({ omitBackground: true });
  const measured = await page.evaluate(async ({ png, bounds }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const pixels = [0.2, 0.5, 0.8].flatMap((x) => [0.5, 0.7, 0.9].map((y) =>
      [...context.getImageData(
        Math.floor(bounds.body.x + bounds.body.width * x),
        Math.floor(bounds.body.y + bounds.body.height * y), 1, 1,
      ).data],
    ));
    const ink = context.getImageData(
      Math.floor(bounds.ink.x), Math.floor(bounds.ink.y),
      Math.max(1, Math.ceil(bounds.ink.width)), Math.max(1, Math.ceil(bounds.ink.height)),
    ).data;
    let maxTextAlpha = 0;
    for (let index = 3; index < ink.length; index += 4) maxTextAlpha = Math.max(maxTextAlpha, ink[index]);
    return { pixels, maxTextAlpha };
  }, { png: png.toString("base64"), bounds });
  return { ...measured, opacityChain: bounds.opacityChain, textStyle: bounds.textStyle, chrome: bounds.chrome };
}

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
  test(`${theme}: paper opacity changes independently of image pixels, clarity, text and controls`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 420, height: 400 });
    await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="rgb(8,200,240)"/></svg>',
    }));
    await openApp(page, "note-1", { theme, note: { bgOpacity: 100 } });
    await page.locator(".tiptap").fill(text);
    await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toBe(text);
    const evidence = [];
    for (const image of [false, true]) {
      let reference: number[][] = [];
      let referenceText: Awaited<ReturnType<typeof surfacePixels>>["textStyle"] | undefined;
      let referenceChrome: Awaited<ReturnType<typeof surfacePixels>>["chrome"] | undefined;
      if (image) {
        await page.evaluate((hash) => {
          const mock = (window as any).__mock;
          Object.assign(mock.note, { bgHash: hash, bgChoices: [hash], bgTint: 50 });
          mock.emit("note://changed", { id: 1 });
        }, hash);
      }
      for (const opacity of [100, 50, 0]) {
        await patchNote(page, { bgOpacity: opacity, bgTransparent: false });
        await expect.poll(() => paintedOpacity(page)).toBe(opacity);
        const pixels = await surfacePixels(page);
        if (opacity === 100) {
          reference = pixels.pixels;
          referenceText = pixels.textStyle;
          referenceChrome = pixels.chrome;
        }
        for (const [index, pixel] of pixels.pixels.entries()) {
          expect(Math.abs(pixel[3] - (image ? 255 : Math.round(opacity * 255 / 100)))).toBeLessThanOrEqual(1);
          if (image) {
            // The paper slider must never fade, recolour, or remove the image.
            pixel.forEach((channel, channelIndex) => expect(Math.abs(channel - reference[index][channelIndex])).toBeLessThanOrEqual(1));
          }
        }
        expect(pixels.opacityChain.every((value) => value === "1")).toBe(true);
        expect(pixels.textStyle).toEqual(referenceText);
        expect(pixels.chrome).toEqual(referenceChrome);
        expect(pixels.textStyle.color).toMatch(/^rgb\(/);
        // Thin handwritten glyphs in Paper are antialiased even when the text color and
        // every ancestor are fully opaque. Check that ink remains visible here;
        // the exact opacity/color/shadow contract is checked above.
        expect(pixels.maxTextAlpha).toBeGreaterThanOrEqual(200);
        await expect(page.locator(".tiptap")).toHaveText(text);
        const native = await page.evaluate(() => (window as any).__mock.appliedSurfaces.at(-1));
        if (opacity < 100) expect(native.color).toBeNull();
        else expect(native.color).toHaveLength(3);
        evidence.push({ image, opacity, ...pixels, native });
        if (theme === "paper" && ((!image && opacity === 50) || (image && opacity === 0))) {
          await page.screenshot({ path: testInfo.outputPath(image ? "image-with-zero-paper.png" : "half-opacity-paper.png"), omitBackground: true });
        }
      }
    }
    await page.locator(".tiptap").press("End");
    await page.locator(".tiptap").pressSequentially(" Still editable.");
    await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toContain("Still editable.");
    // Over an image the popup's slider is the paper tint; none of it leaves the image as it is.
    expect((await savedNote(page)).bgTint).toBe(50);
    await patchNote(page, { bgTint: 0 });
    await expect(page.locator('[class*="_bgTint_"]')).toHaveCSS("opacity", "0");
    expect((await savedNote(page)).bgOpacity).toBe(0);
    const clearImage = await surfacePixels(page);
    for (const pixel of clearImage.pixels) {
      pixel.forEach((channel, index) => expect(Math.abs(channel - [8, 200, 240, 255][index])).toBeLessThanOrEqual(1));
    }
    evidence.push({ image: true, opacity: 0, tint: 0, ...clearImage });
    await patchNote(page, { bgOpacity: 100 });
    await expect.poll(() => paintedOpacity(page)).toBe(100);
    expect((await savedNote(page)).bgHash).toBe(hash);
    expect((await savedNote(page)).bgTint).toBe(0);
    await testInfo.attach("background-alpha.json", { body: JSON.stringify(evidence, null, 2), contentType: "application/json" });
    if (theme === "paper") await page.screenshot({ path: testInfo.outputPath("opacity-note.png"), omitBackground: true });

    // The popup that sets these values is a window of its own and stays opaque and readable,
    // whatever the paper of its note.
    await page.setViewportSize({ width: 332, height: 600 });
    await openApp(page, "notepanel-1", { theme, note: { bgOpacity: 0 } });
    const panel = page.locator("[data-note-panel]");
    await expect(paperStrength(page)).toHaveValue("0");
    await expect(panel).toHaveCSS("opacity", "1");
    expect(await panel.evaluate((el) => getComputedStyle(el).backgroundColor)).toMatch(/^rgb\(/);
    await setPaper(page, 50);
    expect(await paperPatches(page)).toEqual([{ bgOpacity: 50, bgTransparent: false }]);
    await expect(panel).toHaveCSS("opacity", "1");
    if (theme === "paper") await page.screenshot({ path: testInfo.outputPath("opacity-controls.png") });
  });
}

test("legacy transparent notes retain their opacity and image choices until the slider is applied", async ({ page }) => {
  const note = { bgTransparent: true, bgOpacity: 37, bgHash: hash, bgChoices: [hash], bgTint: 64 };
  await openApp(page, "notepanel-1", { note });
  await openPanelMore(page);
  const slider = paperStrength(page);
  const legacy = textOnly(page);
  await expect(slider).toHaveValue("0");
  await expect(legacy).toBeChecked();
  // Moving the slider leaves "text only": the image is shown again under the chosen tint.
  await slider.press("ArrowRight");
  await expect(slider).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(slider).toHaveValue("2");
  await expect(legacy).not.toBeChecked();
  expect(await paperPatches(page)).toEqual([{ bgTint: 1, bgTransparent: false }, { bgTint: 2, bgTransparent: false }]);
  await legacy.check();
  await expect(slider).toHaveValue("0");
  expect((await savedNote(page)).bgTint).toBe(2);
  await legacy.uncheck();
  await expect(slider).toHaveValue("2");
  const saved = await savedNote(page);
  // The paper's own opacity and the image choices were never touched.
  expect({ opacity: saved.bgOpacity, hash: saved.bgHash, choices: saved.bgChoices, tint: saved.bgTint, transparent: saved.bgTransparent })
    .toEqual({ opacity: 37, hash, choices: [hash], tint: 2, transparent: false });

  // The note window hides the image only while "text only" is on.
  await openApp(page, "note-1", { note });
  const image = page.locator('[class*="bgImage_"]');
  await expect(image).toHaveCount(0);
  await patchNote(page, { bgTint: 2, bgTransparent: false });
  await expect(image).toHaveCount(1);
  await expect(page.locator('[class*="_bgPaper_"]')).toHaveCSS("opacity", "0.37");
  await patchNote(page, { bgTransparent: true });
  await expect(image).toHaveCount(0);
  await patchNote(page, { bgTransparent: false });
  await expect(image).toHaveCount(1);
});

test("a failed opacity change restores the saved gauge and slow metadata cannot accept a stale second change", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { bgOpacity: 50 } });
  await page.evaluate(() => {
    const target = window as any;
    target.__opacityFail = true;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any = {}) => {
      if (cmd === "note_patch" && args.patch.bgOpacity !== undefined && target.__opacityFail) {
        throw new Error("injected_opacity_error");
      }
      return invoke(cmd, args);
    };
  });
  const slider = paperStrength(page);
  await slider.press("ArrowRight");
  await expect(page.getByRole("alert")).toContainText("injected_opacity_error");
  await expect(slider).toHaveValue("50");
  expect((await savedNote(page)).bgOpacity).toBe(50);
  await page.evaluate(() => { (window as any).__opacityFail = false; });
  // While the save is still on its way the gauge is locked, so a second step cannot be
  // based on a value that is about to change.
  await holdCommand(page, "note_patch");
  await slider.press("ArrowRight");
  await expect.poll(() => heldCommands(page, "note_patch")).toBe(1);
  await expect(slider).toBeDisabled();
  await expect(page.locator("[data-note-panel]")).toHaveAttribute("aria-busy", "true");
  await page.keyboard.press("ArrowRight");
  expect(await heldCommands(page, "note_patch")).toBe(1);
  expect((await savedNote(page)).bgOpacity).toBe(50);
  await releaseCommand(page, "note_patch");
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveValue("51");
  expect((await savedNote(page)).bgOpacity).toBe(51);
  await expect(slider).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(slider).toHaveValue("52");
  await expect.poll(() => savedNote(page).then((note) => note.bgOpacity)).toBe(52);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("default opacity is independent until explicit bulk apply, with pending and failure handling", async ({ page }) => {
  await page.setViewportSize({ width: 448, height: 392 });
  await openApp(page, "settings", {
    fontSize: 20, settings: { defaultNoteTransparent: true, defaultNoteOpacity: 77 },
    note: { bgTransparent: false, bgOpacity: 100 },
  });
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__opacity = { hold: true, fail: false, pending: [] as (() => void)[] };
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any = {}) => {
      if (cmd !== "notes_apply_opacity_all") return invoke(cmd, args);
      const mock = target.__mock;
      mock.calls.push({ cmd, args });
      if (target.__opacity.hold) await new Promise<void>((resolve) => target.__opacity.pending.push(resolve));
      if (target.__opacity.fail) throw new Error("injected_bulk_opacity_error");
      Object.assign(mock.note, { bgOpacity: args.opacity, bgTransparent: false });
      Object.assign(mock.settings, { defaultNoteOpacity: args.opacity, defaultNoteTransparent: false });
      mock.emit("note://changed", { id: 1 });
      mock.emit("settings://changed", { ...mock.settings });
      return 1;
    };
  });
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  const slider = defaultOpacity(page);
  await expect(slider).toHaveValue("0");
  await setOpacity(slider, 50);
  expect(await page.evaluate(() => ({
    note: (window as any).__mock.note.bgOpacity,
    saved: (window as any).__mock.settings.defaultNoteOpacity,
    legacy: (window as any).__mock.settings.defaultNoteTransparent,
  }))).toEqual({ note: 100, saved: 50, legacy: false });
  await applyToExisting(page, ["Paper opacity"]);
  const apply = applyPanel(page).getByRole("button", { name: "Apply", exact: true });
  await expect(apply).toBeDisabled();
  await expect(slider).toBeDisabled();
  await apply.dispatchEvent("click");
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "notes_apply_opacity_all"))).toHaveLength(1);
  await page.evaluate(() => {
    const state = (window as any).__opacity;
    state.fail = true; state.hold = false;
    state.pending.splice(0).forEach((resolve: () => void) => resolve());
  });
  await expect(page.getByRole("status")).toContainText("injected_bulk_opacity_error");
  await expect(apply).toBeEnabled();
  expect(await page.evaluate(() => (window as any).__mock.note.bgOpacity)).toBe(100);
  await page.evaluate(() => { (window as any).__opacity.fail = false; });
  await apply.click();
  await expect(page.getByRole("status")).toContainText("Applied to 1 note");
  expect(await page.evaluate(() => (window as any).__mock.note.bgOpacity)).toBe(50);
  const dimensions = await page.locator("main").evaluate((main) => ({ scroll: main.scrollWidth, client: main.clientWidth }));
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.client + 1);
});

test("a failed draft read overrides zero opacity until successful recovery", async ({ page }) => {
  await openApp(page, "note-1", {
    waitForNoteReady: false, nativeDraft: { version: 1 }, note: { bgOpacity: 0, color: "blue" },
  });
  await expect(page.getByRole("alert")).toContainText("invalid_native_draft");
  await expect(page.locator("[data-note-surface]")).toHaveCSS("background-color", "rgb(227, 239, 255)");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.appliedSurfaces.at(-1)?.color)).toEqual([227, 239, 255]);
  await page.evaluate(() => { (window as any).__mock.nativeDraft = null; });
  await page.getByRole("button", { name: "Retry saving", exact: true }).click();
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.appliedSurfaces.at(-1)?.color)).toBeNull();
  await expect(page.locator("[data-note-surface]")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});
