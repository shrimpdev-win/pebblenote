import { expect, test, type Page } from "@playwright/test";
import { applyPanel, applyToExisting, heldCommands, holdCommand, openAdvancedSettings, openApp, openPanelMore, patchNote, releaseCommand } from "./mock";

const hash = "a".repeat(64);
const otherHash = "b".repeat(64);
const background = { hash, tint: 64, blur: false, pos: 50 };
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jULsAAAAASUVORK5CYII=", "base64");
// A note's own look is set in its settings popup (window `notepanel-1`, with its own mock
// state); the note window (`note-1`) paints what the saved note says after `note://changed`.
const paperStrength = (page: Page) => page.getByRole("slider", { name: "Paper strength", exact: true });
const savedNote = (page: Page) => page.evaluate(() => ({ ...(window as any).__mock.note }));
const notePatches = (page: Page) => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_patch").map((call: any) => call.args.patch));
const pickSeveral = async (page: Page) => {
  await openPanelMore(page);
  await page.getByRole("switch", { name: "Pick several and use one at random", exact: true }).check();
};
const routeImages = (page: Page) => page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/png", body: image }));
// Defaults for new notes live in Settings > Notes; image fine-tuning and the transparent
// default sit in that section's advanced fold.
const backgroundSettings = async (page: Page) => {
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await openAdvancedSettings(page);
};
async function setClarity(page: Page, clarity: 0 | 50 | 100) {
  const slider = page.getByRole("slider", { name: "Image visibility", exact: true });
  if (clarity === 50) {
    const box = await slider.boundingBox();
    expect(box).not.toBeNull();
    await slider.click({ position: { x: box!.width / 2, y: box!.height / 2 } });
  } else {
    await slider.press(clarity === 0 ? "Home" : "End");
  }
  await expect(slider).toHaveValue(String(clarity));
  await expect(slider).toHaveAttribute("aria-valuetext", `${clarity}%`);
  await expect(slider.locator("xpath=..").locator("output")).toHaveText(`${clarity}%`);
}

async function bodyPixels(page: Page) {
  const body = await page.locator(".tiptap").evaluate((editor) => {
    const bounds = editor.parentElement!.getBoundingClientRect();
    const note = editor.parentElement!.parentElement!;
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, paper: getComputedStyle(note).backgroundColor.match(/[\d.]+/g)!.slice(0, 3).map(Number) };
  });
  const screenshot = await page.screenshot();
  const pixels = await page.evaluate(async ({ png, bounds }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return [0.2, 0.5, 0.8].flatMap((x) => [0.25, 0.5, 0.75].map((y) => ({
      x, y, rgb: [...context.getImageData(Math.floor(bounds.x + bounds.width * x), Math.floor(bounds.y + bounds.height * y), 1, 1).data].slice(0, 3),
    })));
  }, { png: screenshot.toString("base64"), bounds: body });
  return { pixels, paper: body.paper };
}

for (const appearance of [
  { theme: "fluent", mode: "light" as const }, { theme: "fluent", mode: "dark" as const },
  ...["paper", "neon", "aurora", "pop"].map((theme) => ({ theme, mode: "light" as const })),
]) {
  test(`${appearance.theme} ${appearance.mode}: paper strength over an image covers 0 to 100 percent across the entire note body`, async ({ page }, testInfo) => {
    const rgb = [8, 200, 240];
    await page.setViewportSize({ width: 420, height: 360 });
    await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="rgb(8,200,240)"/></svg>',
    }));
    await openApp(page, "note-1", { ...appearance, note: { bgHash: hash, bgTint: 82 } });
    const measurements = [];
    for (const tint of [100, 50, 0]) {
      await patchNote(page, { bgTint: tint, bgTransparent: false });
      await expect(page.locator('[class*="_bgTint_"]')).toHaveCSS("opacity", String(tint / 100));
      const { paper, pixels } = await bodyPixels(page);
      const expected = paper.map((channel, i) => Math.round(channel * tint / 100 + rgb[i] * (1 - tint / 100)));
      for (const pixel of pixels) {
        pixel.rgb.forEach((channel, i) => expect(Math.abs(channel - expected[i]), `${tint}% paper, body ${pixel.x},${pixel.y}, channel ${i}`).toBeLessThanOrEqual(2));
      }
      expect((await savedNote(page)).bgHash).toBe(hash);
      measurements.push({ tint, expected, pixels });
    }
    await testInfo.attach("body-image-pixels.json", { body: JSON.stringify(measurements, null, 2), contentType: "application/json" });

    // The popup's one slider reaches both ends and the middle, and saves exactly that tint.
    await page.setViewportSize({ width: 332, height: 600 });
    await openApp(page, "notepanel-1", { ...appearance, note: { bgHash: hash, bgTint: 82 } });
    const slider = paperStrength(page);
    await expect(slider).toHaveValue("82");
    for (const [key, value] of [["Home", 0], ["End", 100]] as const) {
      await slider.press(key);
      await expect(slider).toHaveValue(String(value));
      await expect(slider).toHaveAttribute("aria-valuetext", `${value}%`);
      await expect(slider.locator("xpath=../..").locator("output")).toHaveText(`${value}%`);
      await expect.poll(() => savedNote(page).then((note) => note.bgTint)).toBe(value);
      await expect(slider).toBeEnabled();
    }
    const box = (await slider.boundingBox())!;
    await slider.click({ position: { x: box.width / 2, y: box.height / 2 } });
    await expect(slider).toHaveValue("50");
    await expect.poll(() => savedNote(page).then((note) => note.bgTint)).toBe(50);
    expect(await notePatches(page)).toEqual([0, 100, 50].map((bgTint) => ({ bgTint, bgTransparent: false })));
    expect((await savedNote(page)).bgHash).toBe(hash);
  });
}

test("default backgrounds do not override an existing note or undo its explicit removal", async ({ page }) => {
  await routeImages(page);
  const settings = { defaultNoteBg: background, noteBackgrounds: [hash] };
  const defaults = () => page.evaluate(() => ({
    hash: (window as any).__mock.settings.defaultNoteBg.hash,
    updated: (window as any).__mock.calls.some((call: any) => call.cmd === "settings_update"),
  }));
  // An existing note without an image stays without one, whatever the default is.
  await openApp(page, "note-1", { settings });
  const layer = page.locator('[class*="bgImage_"]');
  await expect(layer).toHaveCount(0);
  await patchNote(page, { background: hash });
  await expect(layer).toHaveCSS("background-image", `url("http://mmblob.localhost/preview/${hash}")`);
  await patchNote(page, { background: "" });
  await expect(layer).toHaveCount(0);
  expect(await defaults()).toEqual({ hash, updated: false });

  // The popup shows the note's own choice, not the default, and removing is explicit.
  await openApp(page, "notepanel-1", { settings });
  const none = page.getByRole("button", { name: "None", exact: true });
  const saved = page.getByRole("button", { name: "Saved background 1", exact: true });
  await expect(none).toHaveAttribute("aria-pressed", "true");
  await expect(saved).toHaveAttribute("aria-pressed", "false");
  await saved.click();
  await expect(saved).toHaveAttribute("aria-pressed", "true");
  await expect(none).toHaveAttribute("aria-pressed", "false");
  expect((await savedNote(page)).bgHash).toBe(hash);
  await none.click();
  await expect(none).toHaveAttribute("aria-pressed", "true");
  expect((await savedNote(page)).bgHash).toBeNull();
  expect(await notePatches(page)).toEqual([{ background: hash }, { background: "" }]);
  expect(await defaults()).toEqual({ hash, updated: false });
});

test("a note applies selected image candidates once, retains them while editing, and clears them explicitly", async ({ page }, testInfo) => {
  await routeImages(page);
  const settings = { noteBackgrounds: [hash, otherHash], defaultNoteBg: background, defaultNoteBgChoices: [hash] };
  await page.setViewportSize({ width: 332, height: 720 });
  await openApp(page, "notepanel-1", { settings });
  await pickSeveral(page);
  const first = page.getByRole("button", { name: "Saved background 1", exact: true });
  const second = page.getByRole("button", { name: "Saved background 2", exact: true });
  const apply = page.getByRole("button", { name: "Apply a random selection", exact: true });
  const applyClear = page.getByRole("button", { name: "Apply cleared selection", exact: true });
  await expect(applyClear).toBeDisabled();
  await first.click();
  await second.click();
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(second).toHaveAttribute("aria-pressed", "true");
  // Ticking candidates is only a draft until it is applied.
  expect(await notePatches(page)).toEqual([]);
  expect((await savedNote(page)).bgHash).toBeNull();
  await apply.click();
  await expect.poll(() => savedNote(page).then((note) => note.bgChoices)).toEqual([hash, otherHash]);
  expect(await notePatches(page)).toEqual([{ backgroundChoices: [hash, otherHash] }]);
  const chosen = (await savedNote(page)).bgHash;
  expect([hash, otherHash]).toContain(chosen);
  expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBgChoices)).toEqual([hash]);
  // Adjusting the paper keeps the candidates, and the keyboard stays on the slider.
  const slider = paperStrength(page);
  await slider.fill("50");
  await slider.press("Tab");
  await expect.poll(() => savedNote(page).then((note) => note.bgTint)).toBe(50);
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => savedNote(page).then((note) => note.bgTint)).toBe(51);
  await expect(slider).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => savedNote(page).then((note) => note.bgTint)).toBe(52);
  expect((await savedNote(page)).bgChoices).toEqual([hash, otherHash]);
  expect((await savedNote(page)).bgHash).toBe(chosen);
  await page.screenshot({ path: testInfo.outputPath("background-popup.png") });
  // Unticking everything is again only a draft; "None" removes the image at once.
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(second).toHaveAttribute("aria-pressed", "true");
  await first.click();
  await second.click();
  await expect(applyClear).toBeEnabled();
  expect((await savedNote(page)).bgHash).toBe(chosen);
  await page.getByRole("button", { name: "None", exact: true }).click();
  await expect.poll(() => savedNote(page).then((note) => note.bgChoices)).toEqual([]);
  expect((await savedNote(page)).bgHash).toBeNull();
  await expect(page.getByRole("button", { name: "None", exact: true })).toHaveAttribute("aria-pressed", "true");

  // In the note window, typing keeps the chosen image and its candidates.
  await page.setViewportSize({ width: 900, height: 640 });
  await openApp(page, "note-1", { settings, note: { bgHash: chosen, bgChoices: [hash, otherHash], bgTint: 52 } });
  const layer = page.locator('[class*="bgImage_"]');
  await expect(layer).toHaveCSS("background-image", `url("http://mmblob.localhost/preview/${chosen}")`);
  await page.locator(".tiptap").fill("The newest text keeps the chosen image");
  await expect.poll(() => savedNote(page).then((note) => note.contentText)).toBe("The newest text keeps the chosen image");
  expect((await savedNote(page)).bgHash).toBe(chosen);
  expect((await savedNote(page)).bgChoices).toEqual([hash, otherHash]);
  await expect(layer).toHaveCSS("background-image", `url("http://mmblob.localhost/preview/${chosen}")`);
  await page.screenshot({ path: testInfo.outputPath("background-note.png") });
  await patchNote(page, { background: "" });
  await expect(layer).toHaveCount(0);
  expect((await savedNote(page)).bgChoices).toEqual([]);
  await expect(page.locator(".tiptap")).toHaveText("The newest text keeps the chosen image");
});

test("background settings have their own section and candidate defaults leave existing notes unchanged until apply", async ({ page }, testInfo) => {
  await routeImages(page);
  const oldHash = "c".repeat(64);
  await openApp(page, "settings", { note: { bgHash: oldHash }, settings: { noteBackgrounds: [hash, otherHash] } });
  await expect(page.getByRole("group", { name: "Default note color", exact: true })).toHaveCount(0);
  await expect(page.getByRole("switch", { name: /^Transparent new notes/ })).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Note background images", exact: true })).toHaveCount(0);
  await backgroundSettings(page);
  await expect(page.getByRole("button", { name: "Notes", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "Notes", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "Default note color", exact: true })).toBeVisible();
  await expect(page.getByRole("switch", { name: /^Transparent new notes/ })).toBeVisible();
  await page.getByRole("button", { name: "Saved background 1", exact: true }).click();
  await page.getByRole("button", { name: "Saved background 2", exact: true }).click();
  await expect(page.getByText("2 backgrounds selected", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBgChoices)).toEqual([hash, otherHash]);
  expect(await page.evaluate(() => (window as any).__mock.note.bgHash)).toBe(oldHash);
  expect(await page.evaluate(() => (window as any).__mock.calls.some((call: any) => call.cmd === "notes_apply_background_all"))).toBe(false);
  await page.screenshot({ path: testInfo.outputPath("background-settings.png"), fullPage: true });
  await applyToExisting(page, ["Background image"]);
  await expect(page.getByRole("status")).toContainText("Applied to 1 note");
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "notes_apply_background_all").at(-1).args.choices)).toEqual([hash, otherHash]);
  expect(await page.evaluate(() => (window as any).__mock.note.bgChoices)).toEqual([hash, otherHash]);
  const chosen = await page.evaluate(() => (window as any).__mock.note.bgHash);
  expect([hash, otherHash]).toContain(chosen);
  await page.getByRole("button", { name: "No image", exact: true }).click();
  expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBgChoices)).toEqual([]);
  expect(await page.evaluate(() => (window as any).__mock.note.bgHash)).toBe(chosen);
  await page.getByRole("button", { name: "Saved background 1", exact: true }).click();
  await page.getByRole("button", { name: "Saved background 2", exact: true }).click();
  await page.getByRole("button", { name: "Remove: Saved background 1", exact: true }).click();
  await expect(page.getByText("1 background selected", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBgChoices)).toEqual([otherHash]);
  expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBg?.hash)).toBe(otherHash);
  await page.getByRole("button", { name: "No image", exact: true }).click();
  expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBgChoices)).toEqual([]);
  await applyToExisting(page, ["Background image"]);
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.bgHash)).toBe(null);
  expect(await page.evaluate(() => (window as any).__mock.note.bgChoices)).toEqual([]);
  await page.getByRole("button", { name: "Display & text", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Display & text", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "Note background images", exact: true })).toHaveCount(0);
});

test("setting a note as the default uses its applied candidates rather than an unapplied gallery draft", async ({ page }, testInfo) => {
  await routeImages(page);
  await page.setViewportSize({ width: 332, height: 720 });
  await openApp(page, "notepanel-1", { note: { bgHash: hash, bgChoices: [hash] }, settings: { noteBackgrounds: [hash, otherHash] } });
  await pickSeveral(page);
  await page.getByRole("button", { name: "Saved background 2", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saved background 2", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Use this look for new notes", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("New notes will now start with this look");
  expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBgChoices)).toEqual([hash]);
  expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBg.hash)).toBe(hash);
  expect((await savedNote(page)).bgChoices).toEqual([hash]);
  const applyAll = page.getByRole("button", { name: "Apply this background to all notes", exact: true });
  const confirm = page.getByRole("alertdialog", { name: "Apply this background to all notes", exact: true });
  const applied = () => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "notes_apply_background_all").length);
  await applyAll.click();
  await expect(confirm).toContainText("1 note will change. This cannot be undone.");
  await expect(confirm).toContainText("New notes will also start with this background.");
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(applyAll).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(confirm.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(applyAll).toBeFocused();
  expect(await page.evaluate(() => (window as any).__mock.panelOpen)).toBe(true);
  expect(await applied()).toBe(0);
  await applyAll.click();
  await page.screenshot({ path: testInfo.outputPath("apply-all-confirm.png") });
  await confirm.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Applied background to 1 note.");
  await expect(applyAll).toBeFocused();
  expect(await applied()).toBe(1);
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "notes_apply_background_all").at(-1).args.choices)).toEqual([hash]);
});

test("global image visibility stores every slider endpoint without changing existing notes before apply", async ({ page }, testInfo) => {
  await routeImages(page);
  await openApp(page, "settings", {
    note: { bgHash: hash, bgTint: 82, bgChoices: [hash] },
    settings: { noteBackgrounds: [hash, otherHash], defaultNoteBg: background, defaultNoteBgChoices: [hash, otherHash] },
  });
  await backgroundSettings(page);
  const slider = page.getByRole("slider", { name: "Image visibility", exact: true });
  await expect(slider).toHaveAttribute("min", "0");
  await expect(slider).toHaveAttribute("max", "100");
  await expect(slider).toHaveAttribute("step", "1");
  await expect(slider).toHaveValue("36");
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.settings.defaultNoteBg.tint)).toBe(63);
  await expect(slider).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.settings.defaultNoteBg.tint)).toBe(62);
  for (const clarity of [0, 50, 100] as const) {
    await setClarity(page, clarity);
    await expect.poll(() => page.evaluate(() => (window as any).__mock.settings.defaultNoteBg.tint)).toBe(100 - clarity);
    expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBgChoices)).toEqual([hash, otherHash]);
    expect(await page.evaluate(() => (window as any).__mock.note.bgTint)).toBe(82);
  }
  await page.screenshot({ path: testInfo.outputPath("background-clarity-100.png"), fullPage: true });
  await applyToExisting(page, ["Background image"]);
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.bgTint)).toBe(0);
  expect(await page.evaluate(() => (window as any).__mock.note.bgChoices)).toEqual([hash, otherHash]);
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "notes_apply_background_all").at(-1).args.background.tint)).toBe(0);
});

test("per-note paper strength waits for the pending save before accepting the next keyboard step, and late reads cannot roll it back", async ({ page }) => {
  await routeImages(page);
  await openApp(page, "notepanel-1", { note: { bgHash: hash, bgTint: 64 } });
  const slider = paperStrength(page);
  await expect(slider).toHaveValue("64");
  await holdCommand(page, "note_patch");
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => heldCommands(page, "note_patch")).toBe(1);
  // The save is on its way: the gauge shows the new value and takes no further step.
  await expect(slider).toBeDisabled();
  await expect(slider).toHaveValue("65");
  await expect(slider.locator("xpath=../..").locator("output")).toHaveText("65%");
  await page.keyboard.press("ArrowRight");
  expect(await heldCommands(page, "note_patch")).toBe(1);
  expect((await savedNote(page)).bgTint).toBe(64);
  await releaseCommand(page, "note_patch");
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveValue("65");
  await expect(slider).toBeFocused();
  // A refresh that was requested earlier and answers late must not undo the newer step.
  await page.evaluate(() => { (window as any).__mock.holdNoteReads = true; });
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => savedNote(page).then((note) => note.bgTint)).toBe(66);
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingNoteReads.length)).toBeGreaterThan(0);
  await expect(slider).toHaveValue("66");
  await expect(slider).toBeEnabled();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => savedNote(page).then((note) => note.bgTint)).toBe(67);
  await page.evaluate(() => (window as any).__mock.releaseNoteReads());
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(slider).toHaveValue("67");
  await expect(slider).toBeFocused();
  expect((await notePatches(page)).map((patch: any) => patch.bgTint)).toEqual([65, 66, 67]);
});

for (const scope of ["note", "settings"] as const) {
  test(`${scope}: a full 64-image selection permits replacement without sending an oversized pool`, async ({ page }) => {
    await routeImages(page);
    const choices = Array.from({ length: 64 }, (_, index) => index.toString(16).padStart(64, "0"));
    const selected = { ...background, hash: choices[0] };
    await openApp(page, scope === "note" ? "notepanel-1" : "settings", {
      note: { bgHash: choices[0], bgChoices: choices },
      settings: { noteBackgrounds: [otherHash, choices[0]], defaultNoteBg: selected, defaultNoteBgChoices: choices },
    });
    // A note that already draws from several images opens its popup in that mode.
    if (scope === "note") await expect(page.getByRole("switch", { name: "Pick several and use one at random", exact: true })).toBeChecked();
    else await backgroundSettings(page);
    const limit = page.getByText("You can select up to 64 backgrounds. Deselect an image to choose another.", { exact: true });
    const newCandidate = page.getByRole("button", { name: "Saved background 1", exact: true });
    const previousCandidate = page.getByRole("button", { name: "Saved background 2", exact: true });
    await expect(limit).toBeVisible();
    await expect(newCandidate).toBeDisabled();
    await expect(previousCandidate).toBeEnabled();
    await previousCandidate.click();
    await expect(newCandidate).toBeEnabled();
    await expect(limit).toHaveCount(0);
    await newCandidate.click();
    await expect(limit).toBeVisible();
    await expect(previousCandidate).toBeDisabled();
    const expected = [...choices.slice(1), otherHash];
    if (scope === "note") {
      // Toggling the draft has not changed the persisted note yet.
      expect(await page.evaluate(() => (window as any).__mock.note.bgChoices)).toEqual(choices);
      await page.getByRole("button", { name: "Apply a random selection", exact: true }).click();
      await expect.poll(() => page.evaluate(() => (window as any).__mock.note.bgChoices)).toEqual(expected);
    } else {
      expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBgChoices)).toEqual(expected);
      expect(await page.evaluate(() => (window as any).__mock.note.bgChoices)).toEqual(choices);
      // Editing the template must retain the entire candidate selection.
      await setClarity(page, 50);
      await page.getByRole("button", { name: "Bottom", exact: true }).click();
      await page.getByRole("switch", { name: "Soft blur on the background image", exact: true }).click();
      expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBgChoices)).toEqual(expected);
      expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteBg)).toMatchObject({ tint: 50, pos: 100, blur: true });
    }
    const sentPools = await page.evaluate(() => (window as any).__mock.calls.flatMap((call: any) => {
      const pool = call.args.patch?.backgroundChoices ?? call.args.patch?.defaultNoteBgChoices;
      return pool ? [pool.length] : [];
    }));
    expect(sentPools.length).toBeGreaterThan(0);
    expect(sentPools.every((count: number) => count <= 64)).toBe(true);
  });
}

test("bulk background changes and late metadata reads preserve an in-flight editor save", async ({ page }) => {
  await routeImages(page);
  await openApp(page, "note-1", { save: "hold", note: { bgHash: hash, title: "Previous title" } });
  await page.getByRole("textbox", { name: "Title", exact: true }).fill("Newest title");
  await page.locator(".tiptap").fill("Newest body while background changes");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSaves.length)).toBe(1);
  await page.evaluate(() => { (window as any).__mock.holdNoteReads = true; });
  // "Apply this background to all notes" is pressed in the popup, another window; this
  // window only hears the change announced.
  await page.evaluate((background) => (window as any).__TAURI_INTERNALS__.invoke("notes_apply_background_all", { background, choices: [background.hash] }), { ...background, tint: 82 });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingNoteReads.length)).toBe(1);
  await page.evaluate(() => (window as any).__mock.releaseSaves());
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.title)).toBe("Newest title");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("pn.note.draft.1"))).toBe(null);
  await page.evaluate(() => { const m = (window as any).__mock; m.holdNoteReads = false; m.pendingNoteReads.splice(0).forEach((done: () => void) => done()); });
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Newest title");
  await expect(page.locator(".tiptap")).toHaveText("Newest body while background changes");
  expect(await page.evaluate(() => (window as any).__mock.note.bgHash)).toBe(hash);
});

test("appearance apply exposes pending state, prevents duplicate submission, and permits retry", async ({ page }) => {
  await routeImages(page);
  await openApp(page, "settings", { settings: { defaultNoteBg: background, noteBackgrounds: [hash] } });
  await backgroundSettings(page);
  await page.evaluate(() => { (window as any).__mock.apply = "hold"; });
  await applyToExisting(page, ["Background image"]);
  const apply = applyPanel(page).getByRole("button", { name: "Apply", exact: true });
  await expect(apply).toBeDisabled();
  await expect(page.getByRole("button", { name: "Saved background 1", exact: true })).toBeDisabled();
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "true");
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "notes_apply_background_all").length)).toBe(1);
  await page.evaluate(() => { const m = (window as any).__mock; m.apply = "ok"; m.pendingApplies.splice(0).forEach((done: () => void) => done()); });
  await expect(page.getByRole("status")).toContainText("Applied to 1 note");
  // A failure keeps the choice open for a retry.
  await page.evaluate(() => { (window as any).__mock.apply = "fail"; });
  await applyToExisting(page, ["Background image"]);
  await expect(page.getByRole("status")).toContainText("injected_apply_error");
  await expect(apply).toBeEnabled();
  await page.evaluate(() => { (window as any).__mock.apply = "ok"; });
  await apply.click();
  await expect(page.getByRole("status")).toContainText("Applied to 1 note");
});

test("late settings responses cannot replace a newer settings event", async ({ page }) => {
  await openApp(page, "settings");
  await backgroundSettings(page);
  await page.evaluate(() => { (window as any).__mock.holdSettings = true; });
  const colors = page.getByRole("group", { name: "Default note color", exact: true });
  await colors.getByRole("button", { name: "Blue", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSettings.length)).toBe(1);
  await page.evaluate(() => {
    const m = (window as any).__mock;
    m.settings.defaultNoteColor = "green"; m.emit("settings://changed", { ...m.settings });
    m.holdSettings = false; m.pendingSettings.splice(0).forEach((done: () => void) => done());
  });
  await expect(colors.getByRole("button", { name: "Green", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(colors.getByRole("button", { name: "Blue", exact: true })).toHaveAttribute("aria-pressed", "false");
});

test("per-note transparency preserves content and image choice and supports keyboard editing", async ({ page }, testInfo) => {
  await routeImages(page);
  await openApp(page, "note-1", { settings: { defaultNoteTransparent: true }, note: { bgHash: hash, bgTransparent: false } });
  const hide = page.getByRole("button", { name: "Hide (you can reopen it from the library)", exact: true });
  const bar = hide.locator("xpath=..");
  // Height is left out: the formatting toolbar takes the lower end of the text area while it shows.
  const geometry = () => page.locator(".tiptap").evaluate((editor) => {
    const body = editor.parentElement!.getBoundingClientRect();
    return { x: body.x, y: body.y, width: body.width };
  });
  const initialBar = await bar.boundingBox();
  const initialBody = await geometry();
  const clearBar = async () => {
    await expect(bar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(bar).toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
    expect(await bar.boundingBox()).toEqual(initialBar);
    expect(await geometry()).toEqual(initialBody);
  };
  await expect(page.locator('[class*="bgImage_"]')).toHaveCount(1);
  // "Show text only" is switched in the popup; the note window follows the saved note.
  await patchNote(page, { bgTransparent: true });
  await expect(page.locator('[class*="bgImage_"]')).toHaveCount(0);
  await expect(page.locator('[class*="note_"]').first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const surface = await page.locator(".tiptap").evaluate((editor) => [document.documentElement, document.body, document.getElementById("root")!, editor.parentElement!].map((node) => getComputedStyle(node).backgroundColor));
  expect(surface.every((color) => color === "rgba(0, 0, 0, 0)")).toBe(true);
  await bar.hover();
  await clearBar();
  await page.locator(".tiptap").fill("Visible editable content on a transparent note");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toBe("Visible editable content on a transparent note");
  await expect(page.locator(".tiptap")).toBeFocused();
  await expect(hide).toBeVisible();
  await expect(bar).toHaveCSS("opacity", "1");
  await clearBar();
  await page.screenshot({ path: testInfo.outputPath("transparent-editing.png"), omitBackground: true });
  await page.mouse.move(-10, -10);
  await page.locator(".tiptap").evaluate((editor) => (editor as HTMLElement).blur());
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(bar).toHaveCSS("opacity", "0");
  await clearBar();
  await page.screenshot({ path: testInfo.outputPath("transparent-idle.png"), omitBackground: true });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await patchNote(page, { bgTransparent: false });
  await expect(page.locator('[class*="bgImage_"]')).toHaveCount(1);
  expect((await savedNote(page)).bgHash).toBe(hash);
  await expect(page.locator(".tiptap")).toHaveText("Visible editable content on a transparent note");

  // The switch itself: keyboard-operable in the popup, which stays opaque, and it sends only the flag.
  await page.setViewportSize({ width: 332, height: 720 });
  await openApp(page, "notepanel-1", { settings: { defaultNoteTransparent: true }, note: { bgHash: hash, bgTransparent: false } });
  await openPanelMore(page);
  const transparent = page.getByRole("switch", { name: "Show text only", exact: true });
  await transparent.focus();
  await page.keyboard.press("Space");
  await expect(transparent).toBeChecked();
  await expect(transparent).toBeFocused();
  await expect(paperStrength(page)).toHaveValue("0");
  expect(await page.locator("[data-note-panel]").evaluate((panel) => getComputedStyle(panel).backgroundColor)).toMatch(/^rgb\(/);
  await page.keyboard.press("Space");
  await expect(transparent).not.toBeChecked();
  await expect(paperStrength(page)).toHaveValue("82");
  expect(await notePatches(page)).toEqual([{ bgTransparent: true }, { bgTransparent: false }]);
  expect((await savedNote(page)).bgHash).toBe(hash);
});

test("global transparency default and existing-note application are separate actions", async ({ page }) => {
  await openApp(page, "settings");
  await backgroundSettings(page);
  const toggle = page.getByRole("switch", { name: /^Transparent new notes/ });
  await toggle.press("Space");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => (window as any).__mock.calls.some((c: any) => c.cmd === "notes_apply_transparency_all"))).toBe(false);
  await applyToExisting(page, ["Transparent mode"]);
  await expect(page.getByRole("status")).toContainText("Applied to 1 note");
  expect(await page.evaluate(() => (window as any).__mock.note.bgTransparent)).toBe(true);
});

test("GIF preview URLs render animation without replacing the stored image URL", async ({ page }) => {
  // Two 1x1 black/white frames, 100ms each, looping. The native protocol is mocked;
  // screenshots verify Chromium actually animates the component's CSS background.
  const gif = Buffer.from("47494638396101000100800000000000ffffff21ff0b4e45545343415045322e30030100000021f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b", "hex");
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/gif", body: gif }));
  await openApp(page, "note-1", { note: { bgHash: hash, bgTint: 20 } });
  const layer = page.locator('[class*="bgImage_"]');
  await expect(layer).toHaveCSS("background-image", `url("http://mmblob.localhost/preview/${hash}")`);
  const seen = new Set<string>();
  const clip = await page.locator(".tiptap").evaluate((editor) => {
    const bounds = editor.getBoundingClientRect();
    return { x: Math.floor(bounds.x + bounds.width / 2), y: Math.floor(bounds.y + bounds.height / 2), width: 4, height: 4 };
  });
  await expect(async () => {
    seen.add((await page.screenshot({ clip })).toString("base64"));
    expect(seen.size).toBeGreaterThan(1);
  }).toPass({ intervals: [50, 70, 90], timeout: 5000 });
});

test("trash icons are monochrome red across all skins, including the library trash tab", async ({ context }) => {
  for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
    const page = await context.newPage();
    await openApp(page, "library", { theme });
    const tab = page.getByRole("button", { name: "Trash", exact: true });
    await expect(tab.locator("svg[data-icon=\"trash\"]")).toHaveCount(1);
    const color = await tab.locator("svg").evaluate((node) => getComputedStyle(node).stroke);
    const [red, green, blue] = color.match(/[\d.]+/g)!.map(Number);
    expect(red).toBeGreaterThan(green);
    expect(red).toBeGreaterThan(blue);
    // Card actions intentionally appear only on hover or keyboard focus.
    // Exercise that user path before querying the accessible action button.
    await page.getByRole("article", { name: "Active note", exact: true }).focus();
    const action = page.getByRole("button", { name: "Move to trash", exact: true });
    await expect(action).toBeVisible();
    await expect(action.locator("svg[data-icon=\"trash\"]")).toHaveCount(1);
    // Card buttons take the theme's danger colour, the same as the tab.
    await expect(action.locator("svg")).toHaveCSS("stroke", color);
    const ratio = await action.evaluate((button) => {
      const rgb = (value: string) => value.match(/[\d.]+/g)!.map(Number).slice(0, 3);
      const lum = (values: number[]) => values.map((value) => { const c = value / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
      const fg = lum(rgb(getComputedStyle(button.querySelector("svg")!).stroke));
      const bg = lum(rgb(getComputedStyle(button).backgroundColor));
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    });
    expect(ratio).toBeGreaterThanOrEqual(4.5);
    await page.close();
  }
});
