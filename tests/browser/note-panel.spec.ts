import { expect, test, type Page } from "@playwright/test";
import { heldCommands, holdCommand, openApp, openPanelMore, releaseCommand } from "./mock";

// The popup is its own window (label `notepanel-<id>`), 332px wide at the 13px text size.
test.use({ viewport: { width: 332, height: 720 } });

const a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jULsAAAAASUVORK5CYII=", "base64");
const routeImages = (page: Page) => page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/png", body: png }));
const calls = (page: Page, cmd: string) =>
  page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd).map((call: any) => call.args), cmd);
const patches = (page: Page) => calls(page, "note_patch").then((all) => all.map((args: any) => args.patch));
/** Everything the popup asked the backend to do, in order (reads and event plumbing left out). */
const sent = (page: Page) => page.evaluate(() => (window as any).__mock.calls
  .filter((call: any) => !call.cmd.startsWith("plugin:") && !["settings_get_all", "note_get", "note_panel_fit"].includes(call.cmd))
  .map((call: any) => [call.cmd, call.args]));
const saved = (page: Page) => page.evaluate(() => ({ ...(window as any).__mock.note }));
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const toggle = (page: Page, name: string) => page.getByRole("switch", { name, exact: true });
const paper = (page: Page) => page.getByRole("slider", { name: "Paper strength", exact: true });
const placement = (page: Page) => page.getByRole("group", { name: "Placement", exact: true });
const backgrounds = (page: Page) => page.getByRole("group", { name: "Background image", exact: true });

test("the popup is titled, and Close and Escape both close it", async ({ page }) => {
  await openApp(page, "notepanel-1");
  await expect(page.getByRole("heading", { level: 1, name: "This note", exact: true })).toBeVisible();
  for (const name of ["Look", "Placement", "Actions"]) await expect(page.getByRole("heading", { level: 2, name, exact: true })).toBeVisible();
  expect(await calls(page, "note_panel_close")).toEqual([]);
  await button(page, "Close").click();
  await expect.poll(() => calls(page, "note_panel_close")).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect.poll(() => calls(page, "note_panel_close")).toHaveLength(2);
  // Escape typed into a field of the popup closes it as well.
  await button(page, "Pick another color").click();
  await page.getByRole("textbox", { name: "Custom color", exact: true }).press("Escape");
  await expect.poll(() => calls(page, "note_panel_close")).toHaveLength(3);
  expect(await patches(page)).toEqual([]);
});

test("each paper colour swatch sends its colour and becomes the selected one", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { color: "yellow" } });
  const colors = [["Blue", "blue"], ["Pink", "pink"], ["Green", "green"], ["Purple", "purple"], ["Gray", "gray"], ["Yellow", "yellow"]];
  await expect(button(page, "Yellow")).toHaveAttribute("aria-pressed", "true");
  for (const [name, id] of colors) {
    await button(page, name).click();
    await expect(button(page, name)).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('[class*="_swatches_"] button[aria-pressed="true"]')).toHaveCount(1);
    await expect(button(page, name).locator("svg")).toHaveCount(1);
    expect((await saved(page)).color).toBe(id);
  }
  expect(await patches(page)).toEqual(colors.map(([, id]) => ({ color: id })));
  await expect(button(page, "Pick another color")).toHaveAttribute("aria-pressed", "false");
});

test("Pick another colour reveals the custom colour field and applies a HEX colour", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { color: "blue" } });
  const open = button(page, "Pick another color");
  const picker = page.getByRole("group", { name: "Custom color", exact: true });
  await expect(open).toHaveAttribute("aria-expanded", "false");
  await expect(picker).toHaveCount(0);
  await open.press("Enter");
  await expect(open).toHaveAttribute("aria-expanded", "true");
  const hex = picker.getByRole("textbox", { name: "Custom color", exact: true });
  // The field starts from the colour the paper has now.
  await expect(hex).toHaveValue("#E3EFFF");
  await hex.fill("orange");
  await expect(hex).toHaveAttribute("aria-invalid", "true");
  await expect(picker.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
  await hex.fill("#2468ac");
  await hex.press("Enter");
  await expect(hex).toHaveValue("#2468AC");
  expect(await patches(page)).toEqual([{ color: "#2468AC" }]);
  // A colour of one's own is shown on the "another colour" swatch, and no preset is selected.
  await expect(open).toHaveAttribute("aria-pressed", "true");
  await expect(open).toHaveCSS("background-color", "rgb(36, 104, 172)");
  await expect(button(page, "Blue")).toHaveAttribute("aria-pressed", "false");
  await open.click();
  await expect(open).toHaveAttribute("aria-expanded", "false");
  await expect(picker).toHaveCount(0);
});

test("background thumbnails choose an image, remove it, and add one from a file", async ({ page }) => {
  await routeImages(page);
  await openApp(page, "notepanel-1", { settings: { noteBackgrounds: [a, b] } });
  const group = backgrounds(page);
  const none = group.getByRole("button", { name: "None", exact: true });
  const second = group.getByRole("button", { name: "Saved background 2", exact: true });
  await expect(none).toHaveAttribute("aria-pressed", "true");
  await expect(second.locator("img")).toHaveAttribute("src", `http://mmblob.localhost/thumb/${b}`);
  await second.click();
  await expect(second).toHaveAttribute("aria-pressed", "true");
  await expect(none).toHaveAttribute("aria-pressed", "false");
  await expect(group.getByRole("button", { name: "Saved background 1", exact: true })).toHaveAttribute("aria-pressed", "false");
  await none.click();
  await expect(none).toHaveAttribute("aria-pressed", "true");
  expect(await patches(page)).toEqual([{ background: b }, { background: "" }]);

  // A cancelled file dialog changes nothing and is not an error.
  const pick = group.getByRole("button", { name: "Choose image file…", exact: true });
  await pick.click();
  await expect.poll(() => calls(page, "note_pick_background")).toEqual([{ id: 1 }]);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(none).toHaveAttribute("aria-pressed", "true");

  // A chosen file comes back as the note with that image applied.
  await page.evaluate((hash) => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any = {}) => {
      const result = await invoke(cmd, args);
      if (cmd !== "note_pick_background") return result;
      Object.assign(target.__mock.note, { bgHash: hash, bgChoices: [hash] });
      return { ...target.__mock.note };
    };
  }, c);
  await pick.click();
  // The note's own image is offered even though the shared gallery does not list it (yet).
  const added = group.getByRole("button", { name: "Saved background 3", exact: true });
  await expect(added).toHaveAttribute("aria-pressed", "true");
  await expect(added.locator("img")).toHaveAttribute("src", `http://mmblob.localhost/thumb/${c}`);
  expect(await calls(page, "note_pick_background")).toEqual([{ id: 1 }, { id: 1 }]);
});

for (const scenario of [
  { name: "plain paper: the slider is the paper's own opacity", note: { bgOpacity: 80 }, shown: 80, key: "ArrowRight",
    patch: { bgOpacity: 81, bgTransparent: false }, hint: "Lighter lets what is behind the note show through." },
  { name: "over an image: the slider is the paper tint on the image", note: { bgHash: a, bgTint: 64, bgOpacity: 80 }, shown: 64, key: "ArrowLeft",
    patch: { bgTint: 63, bgTransparent: false }, hint: "Lighter shows more of the background image." },
  { name: "text only, plain paper: the slider shows 0 and moving it brings the paper back", note: { bgTransparent: true, bgOpacity: 37 }, shown: 0, key: "ArrowRight",
    patch: { bgOpacity: 1, bgTransparent: false }, hint: "Lighter lets what is behind the note show through." },
  { name: "text only, over an image: the slider shows 0 and moving it brings the image back", note: { bgTransparent: true, bgHash: a, bgTint: 64, bgOpacity: 37 }, shown: 0, key: "End",
    patch: { bgTint: 100, bgTransparent: false }, hint: "Lighter shows more of the background image." },
]) {
  test(`${scenario.name}`, async ({ page }) => {
    await routeImages(page);
    await openApp(page, "notepanel-1", { note: scenario.note });
    const slider = paper(page);
    await expect(slider).toHaveValue(String(scenario.shown));
    await expect(slider).toHaveAttribute("min", "0");
    await expect(slider).toHaveAttribute("max", "100");
    await expect(slider).toHaveAttribute("step", "1");
    await expect(slider).toHaveAttribute("aria-valuetext", `${scenario.shown}%`);
    await expect(page.getByText(scenario.hint, { exact: true })).toBeVisible();
    await openPanelMore(page);
    const textOnly = toggle(page, "Show text only");
    if (scenario.note.bgTransparent) await expect(textOnly).toBeChecked();
    else await expect(textOnly).not.toBeChecked();
    const before = await saved(page);

    await slider.press(scenario.key);
    const value = Object.values(scenario.patch)[0] as number;
    await expect.poll(() => patches(page)).toEqual([scenario.patch]);
    await expect(slider).toBeEnabled();
    await expect(slider).toHaveValue(String(value));
    await expect(slider).toHaveAttribute("aria-valuetext", `${value}%`);
    await expect(slider.locator("xpath=../..").locator("output")).toHaveText(`${value}%`);
    // Moving the slider always leaves "text only", and never touches the other amount.
    await expect(textOnly).not.toBeChecked();
    const after = await saved(page);
    expect(after.bgTransparent).toBe(false);
    if ("bgTint" in scenario.patch) expect(after.bgOpacity).toBe(before.bgOpacity);
    else expect(after.bgTint).toBe(before.bgTint);
    expect(after.bgHash).toBe(before.bgHash);
    // Consecutive keyboard steps keep working: focus returns after the save.
    await expect(slider).toBeFocused();
  });
}

test("the slider can be dragged with the pointer and saves once, on release", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { bgOpacity: 100 } });
  const slider = paper(page);
  const box = (await slider.boundingBox())!;
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2, { steps: 4 });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
  expect(await patches(page)).toEqual([]);
  await page.mouse.up();
  await expect.poll(async () => (await patches(page)).length).toBe(1);
  const [patch] = await patches(page);
  expect(patch.bgTransparent).toBe(false);
  expect(patch.bgOpacity).toBeGreaterThanOrEqual(40);
  expect(patch.bgOpacity).toBeLessThanOrEqual(60);
  await expect(slider).toHaveValue(String(patch.bgOpacity));
});

test("More holds the fine-tuning controls, and each one sends its own change", async ({ page }) => {
  await routeImages(page);
  await openApp(page, "notepanel-1", { note: { bgHash: a, bgTint: 40, bgBlur: false, bgPos: 50 } });
  const more = button(page, "More");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(more).toHaveAttribute("aria-controls", "np-more");
  await expect(page.locator("#np-more")).toHaveCount(0);
  await more.press("Enter");
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#np-more")).toBeVisible();

  const textOnly = toggle(page, "Show text only");
  await expect(textOnly).toHaveAccessibleDescription("Hides the paper and background, leaving only the text.");
  await textOnly.click();
  await expect(textOnly).toBeChecked();
  await expect(paper(page)).toHaveValue("0");
  await textOnly.click();
  await expect(textOnly).not.toBeChecked();
  await expect(paper(page)).toHaveValue("40");

  const position = page.getByRole("group", { name: "Background image position", exact: true });
  await expect(position.getByRole("button")).toHaveText(["Top", "Center", "Bottom"]);
  await expect(position.getByRole("button", { name: "Center", exact: true })).toHaveAttribute("aria-pressed", "true");
  await position.getByRole("button", { name: "Top", exact: true }).click();
  await expect(position.getByRole("button", { name: "Top", exact: true })).toHaveAttribute("aria-pressed", "true");
  await position.getByRole("button", { name: "Bottom", exact: true }).click();
  await expect(position.getByRole("button", { name: "Bottom", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(position.locator('button[aria-pressed="true"]')).toHaveCount(1);

  const blur = toggle(page, "Blur the background image slightly");
  await blur.click();
  await expect(blur).toBeChecked();

  // One saved image: there is nothing to pick "several" from.
  await expect(toggle(page, "Pick several and use one at random")).toHaveCount(0);

  await button(page, "Apply this background to all notes").click();
  await page.getByRole("alertdialog", { name: "Apply this background to all notes", exact: true })
    .getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Applied background to 1 note.");
  expect(await calls(page, "notes_apply_background_all")).toEqual([{ background: { hash: a, tint: 40, blur: true, pos: 100 }, choices: [a] }]);

  const lock = toggle(page, "Lock this look");
  await expect(lock).toHaveAccessibleDescription(/leaves this note unchanged/);
  await lock.click();
  await expect(lock).toBeChecked();

  await button(page, "Use the clipboard image as background").click();
  await expect.poll(() => calls(page, "note_background_from_clipboard")).toEqual([{ id: 1 }]);

  expect(await patches(page)).toEqual([
    { bgTransparent: true }, { bgTransparent: false }, { bgPos: 0 }, { bgPos: 100 }, { bgBlur: true }, { bgLocked: true },
  ]);
  await more.click();
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#np-more")).toHaveCount(0);
});

test("without a background image, More leaves out the image-only controls", async ({ page }) => {
  await openApp(page, "notepanel-1");
  await openPanelMore(page);
  await expect(page.getByRole("group", { name: "Background image position", exact: true })).toHaveCount(0);
  await expect(toggle(page, "Blur the background image slightly")).toHaveCount(0);
  await expect(toggle(page, "Pick several and use one at random")).toHaveCount(0);
  await expect(button(page, "Apply this background to all notes")).toHaveCount(0);
  await expect(page.locator("#np-more").getByRole("switch")).toHaveCount(2);
  await expect(page.locator("#np-more").getByRole("button")).toHaveText(["Use the clipboard image as background", "Use this look for new notes"]);
});

test("a clipboard without an image is reported, and the popup stays usable", async ({ page }) => {
  await openApp(page, "notepanel-1");
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any = {}) => {
      const result = await invoke(cmd, args);
      if (cmd === "note_background_from_clipboard") throw new Error("injected_no_clipboard_image");
      return result;
    };
  });
  await openPanelMore(page);
  await button(page, "Use the clipboard image as background").click();
  await expect(page.getByRole("alert")).toContainText("injected_no_clipboard_image");
  await expect(page.locator("[data-note-panel]")).toHaveAttribute("aria-busy", "false");
  // The next action clears the message.
  await button(page, "Blue").click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await patches(page)).toEqual([{ color: "blue" }]);
});

test("several backgrounds: pick a set, apply it once, change it, and clear it", async ({ page }) => {
  await routeImages(page);
  await openApp(page, "notepanel-1", { note: { bgHash: a }, settings: { noteBackgrounds: [a, b, c] } });
  const thumbs = [1, 2, 3].map((n) => backgrounds(page).getByRole("button", { name: `Saved background ${n}`, exact: true }));
  const pressed = () => Promise.all(thumbs.map((thumb) => thumb.getAttribute("aria-pressed")));
  expect(await pressed()).toEqual(["true", "false", "false"]);
  await expect(button(page, "Apply a random selection")).toHaveCount(0);
  await openPanelMore(page);
  const multi = toggle(page, "Pick several and use one at random");
  await expect(multi).not.toBeChecked();
  await multi.press("Space");
  await expect(multi).toBeChecked();
  const apply = button(page, "Apply a random selection");
  await expect(apply).toBeDisabled();
  await expect(page.getByText("Select several images, then apply to choose one at random.", { exact: false })).toBeVisible();

  // In this mode a thumbnail only joins or leaves the selection; nothing is saved yet.
  await thumbs[1].click();
  await thumbs[2].click();
  await thumbs[0].click();
  expect(await pressed()).toEqual(["false", "true", "true"]);
  await expect(backgrounds(page).locator('[class*="_thumbCheck_"]')).toHaveCount(2);
  expect(await patches(page)).toEqual([]);
  await apply.click();
  await expect.poll(() => patches(page)).toEqual([{ backgroundChoices: [b, c] }]);
  await expect(apply).toBeDisabled();
  expect((await saved(page)).bgChoices).toEqual([b, c]);

  // Leaving the mode drops an unapplied draft; the applied set comes back with it.
  await thumbs[0].click();
  await expect(apply).toBeEnabled();
  await multi.click();
  await expect(multi).not.toBeChecked();
  await expect(apply).toHaveCount(0);
  expect(await pressed()).toEqual(["false", "true", "false"]);
  await multi.click();
  expect(await pressed()).toEqual(["false", "true", "true"]);
  await expect(apply).toBeDisabled();

  // An empty selection is applied explicitly, under its own name.
  await thumbs[1].click();
  await thumbs[2].click();
  expect(await pressed()).toEqual(["false", "false", "false"]);
  await expect(apply).toHaveCount(0);
  await button(page, "Apply cleared selection").click();
  await expect.poll(() => patches(page)).toEqual([{ backgroundChoices: [b, c] }, { backgroundChoices: [] }]);
  await expect(backgrounds(page).getByRole("button", { name: "None", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => (window as any).__mock.settings.noteBackgrounds)).toEqual([a, b, c]);
});

test("a note that already draws from several images opens in that mode, and None leaves it", async ({ page }) => {
  await routeImages(page);
  await openApp(page, "notepanel-1", { note: { bgHash: b, bgChoices: [a, b] }, settings: { noteBackgrounds: [a, b, c] } });
  await expect(button(page, "More")).toHaveAttribute("aria-expanded", "true");
  const multi = toggle(page, "Pick several and use one at random");
  await expect(multi).toBeChecked();
  const group = backgrounds(page);
  await expect(group.locator('button[aria-pressed="true"] img')).toHaveCount(2);
  await group.getByRole("button", { name: "None", exact: true }).click();
  await expect.poll(() => patches(page)).toEqual([{ background: "" }]);
  await expect(multi).not.toBeChecked();
  await expect(group.locator('button[aria-pressed="true"] img')).toHaveCount(0);
  // Back in single mode one click applies an image at once.
  await group.getByRole("button", { name: "Saved background 3", exact: true }).click();
  await expect.poll(() => patches(page)).toEqual([{ background: "" }, { background: c }]);
});

test("Use this look for new notes: a plain note stores its colour and paper and clears the default image", async ({ page }) => {
  await openApp(page, "notepanel-1", {
    note: { color: "pink", bgOpacity: 70 },
    settings: { defaultNoteBg: { hash: b, tint: 64, blur: false, pos: 50 }, defaultNoteBgChoices: [b], noteBackgrounds: [b] },
  });
  await openPanelMore(page);
  await button(page, "Use this look for new notes").click();
  await expect(page.getByRole("status")).toHaveText("New notes will now start with this look.");
  expect(await calls(page, "settings_update")).toEqual([{ patch: {
    defaultNoteColor: "pink", defaultNoteTransparent: false, defaultNoteOpacity: 70, clearDefaultNoteBg: true,
  } }]);
  expect(await patches(page)).toEqual([]);
  // The shared gallery itself is untouched.
  await expect(backgrounds(page).getByRole("button", { name: "Saved background 1", exact: true })).toBeVisible();
});

test("Use this look for new notes: a note with images stores the image, its settings and the whole set", async ({ page }) => {
  await routeImages(page);
  await openApp(page, "notepanel-1", {
    note: { color: "#2468AC", bgTransparent: true, bgHash: b, bgChoices: [a, b], bgTint: 40, bgBlur: true, bgPos: 0 },
    settings: { noteBackgrounds: [a, b, c] },
  });
  await openPanelMore(page);
  // An unapplied draft of the selection is not part of the look.
  await backgrounds(page).getByRole("button", { name: "Saved background 3", exact: true }).click();
  await button(page, "Use this look for new notes").click();
  await expect(page.getByRole("status")).toHaveText("New notes will now start with this look.");
  expect(await calls(page, "settings_update")).toEqual([{ patch: {
    defaultNoteColor: "#2468AC", defaultNoteTransparent: true, defaultNoteOpacity: 100,
    defaultNoteBg: { hash: b, tint: 40, blur: true, pos: 0 }, defaultNoteBgChoices: [a, b],
  } }]);
  expect((await saved(page)).bgChoices).toEqual([a, b]);
});

test("placement is one of three, and leaving the desktop detaches the note first", async ({ page }) => {
  await openApp(page, "notepanel-1");
  const group = placement(page);
  const [normal, top, desk] = ["Normal", "On top", "Desktop"].map((name) => group.getByRole("button", { name, exact: true }));
  const chosen = async (choice: typeof normal, hint: RegExp) => {
    await expect(choice).toHaveAttribute("aria-pressed", "true");
    await expect(group.locator('button[aria-pressed="true"]')).toHaveCount(1);
    await expect(group).toHaveAccessibleDescription(hint);
  };
  await expect(group.getByRole("button")).toHaveText(["Normal", "On top", "Desktop"]);
  await chosen(normal, /like any window/);
  // The current choice is not sent again.
  await normal.click();
  await top.click();
  await chosen(top, /above your other windows/);
  await desk.click();
  await chosen(desk, /behind your other windows/);
  expect(await saved(page)).toMatchObject({ desk: true, alwaysOnTop: false });
  await top.click();
  await chosen(top, /above your other windows/);
  expect(await saved(page)).toMatchObject({ desk: false, alwaysOnTop: true });
  await desk.click();
  await chosen(desk, /behind your other windows/);
  await normal.click();
  await chosen(normal, /like any window/);
  expect(await saved(page)).toMatchObject({ desk: false, alwaysOnTop: false });
  expect(await sent(page)).toEqual([
    ["note_patch", { id: 1, patch: { alwaysOnTop: true } }],
    ["note_desk_attach", { id: 1 }],
    ["note_desk_detach", { id: 1 }], ["note_patch", { id: 1, patch: { alwaysOnTop: true } }],
    ["note_desk_attach", { id: 1 }],
    ["note_desk_detach", { id: 1 }], ["note_patch", { id: 1, patch: { alwaysOnTop: false } }],
  ]);
});

test("a note that is already on the desktop opens with Desktop chosen, and a failed change is reported", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { desk: true } });
  const group = placement(page);
  const desk = group.getByRole("button", { name: "Desktop", exact: true });
  await expect(desk).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => { (window as any).__mock.deskPin = "fail"; });
  await group.getByRole("button", { name: "Normal", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("injected_desk_pin_error");
  await expect(desk).toHaveAttribute("aria-pressed", "true");
  await expect(desk).toBeEnabled();
  // The note was not taken off the desktop, so "on top" was not switched on either.
  expect(await patches(page)).toEqual([]);
  await page.evaluate(() => { (window as any).__mock.deskPin = "ok"; });
  await group.getByRole("button", { name: "On top", exact: true }).press("Enter");
  await expect(group.getByRole("button", { name: "On top", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("alert")).toHaveCount(0);
  // The buttons are disabled while the change is saved; the keyboard focus comes back afterwards.
  await expect(group.getByRole("button", { name: "On top", exact: true })).toBeFocused();
});

test("New note, the icon pickers and Hide send their commands; New note and Hide close the popup", async ({ page }) => {
  await openApp(page, "notepanel-1");
  await button(page, "Add file icons").click();
  await expect.poll(() => calls(page, "note_items_pick")).toEqual([{ id: 1, folders: false }]);
  await button(page, "Add folder icons").click();
  await expect.poll(() => calls(page, "note_items_pick")).toEqual([{ id: 1, folders: false }, { id: 1, folders: true }]);
  expect(await calls(page, "note_panel_close")).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await button(page, "New note").click();
  await expect.poll(() => calls(page, "note_panel_close")).toHaveLength(1);
  expect(await calls(page, "note_create")).toEqual([{ nearId: 1 }]);

  await button(page, "Hide").click();
  await expect.poll(() => calls(page, "note_panel_close")).toHaveLength(2);
  expect(await calls(page, "note_hide")).toEqual([{ id: 1 }]);
  expect((await sent(page)).map(([cmd]: [string]) => cmd)).toEqual([
    "note_items_pick", "note_items_pick", "note_create", "note_panel_close", "note_hide", "note_panel_close",
  ]);
});

test("Open the note library sits under Hide, says what it is for, and opens the library", async ({ page }) => {
  await openApp(page, "notepanel-1");
  const library = button(page, "Open the note library");
  await expect(library).toHaveAccessibleDescription("See all notes · reopen hidden notes");
  // A row of its own across the popup, under the Hide tile and clear of it.
  const hide = (await button(page, "Hide").boundingBox())!, box = (await library.boundingBox())!;
  const tiles = (await page.locator('[class*="_tiles_"]').boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(hide.y + hide.height + 7.5);
  expect(Math.abs(box.width - tiles.width)).toBeLessThanOrEqual(1);
  expect(box.height).toBeGreaterThanOrEqual(44);
  await library.click();
  await expect.poll(() => calls(page, "open_panel")).toEqual([{ panel: "library" }]);
  // The note is left alone; the popup closes by itself once the library is in front.
  expect((await sent(page)).map(([cmd]: [string]) => cmd)).toEqual(["open_panel"]);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(library).toBeEnabled();
  await library.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => calls(page, "open_panel")).toHaveLength(2);
});

test("a full icon shelf is reported in the popup", async ({ page }) => {
  await openApp(page, "notepanel-1");
  await page.evaluate(() => { (window as any).__mock.itemPick = "full"; });
  await button(page, "Add file icons").click();
  await expect(page.getByRole("alert")).toContainText("up to 60 icons");
  await expect(button(page, "Add file icons")).toBeEnabled();
});

test("Copy text reads the note again and copies its title and Markdown", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { title: "Before", contentMd: "before" } });
  await page.evaluate((hash) => {
    const mock = (window as any).__mock;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { mock.clipboard = text; } } });
    // Typed in the note window while the popup was open.
    Object.assign(mock.note, { title: "Groceries", contentMd: `- milk\n\n![list](http://mmblob.localhost/orig/${hash})` });
  }, a);
  const copy = button(page, "Copy text");
  await expect(copy).toHaveAttribute("title", "Copies the title and text as Markdown");
  await copy.click();
  await expect(page.getByRole("status")).toHaveText("Copied the note.");
  // Images stored in the app mean nothing elsewhere: they become a plain placeholder.
  expect(await page.evaluate(() => (window as any).__mock.clipboard)).toBe("# Groceries\n\n- milk\n\n[🖼 list]");

  await page.evaluate(() => { Object.assign((window as any).__mock.note, { title: "", contentMd: "just text" }); });
  await copy.click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.clipboard)).toBe("just text");

  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("injected_clipboard_error"); } } });
  });
  await copy.click();
  await expect(page.getByRole("alert")).toContainText("injected_clipboard_error");
  await expect(page.getByRole("status")).toHaveCount(0);
  expect(await patches(page)).toEqual([]);
});

for (const [result, role, message] of [
  ["matched", "status", "Matched the size of the touching note."],
  ["noNeighbor", "alert", "Move this note against another note's edge first."],
  ["noRoom", "alert", "There isn't enough room"],
  ["fail", "alert", "injected_match_size_error"],
] as const) {
  test(`Match size names its note and explains ${result}`, async ({ page }) => {
    await openApp(page, "notepanel-1", { note: { title: "Keep my text" } });
    await page.evaluate((value) => { (window as any).__mock.matchSize = value; }, result);
    const match = button(page, "Match size");
    await expect(match).toHaveAttribute("title", "Make this note the same width and height as a touching note");
    await match.click();
    await expect(page.getByRole(role)).toContainText(message);
    await expect(page.getByRole(role === "status" ? "alert" : "status")).toHaveCount(0);
    expect(await calls(page, "note_match_neighbor_size")).toEqual([{ id: 1 }]);
    expect((await saved(page)).title).toBe("Keep my text");
    expect(await calls(page, "note_panel_close")).toEqual([]);
    await expect(match).toBeEnabled();
  });
}

test("Delete asks in a dialog before it moves the note to the trash, and App settings opens the settings window", async ({ page }) => {
  await openApp(page, "notepanel-1");
  const footer = page.locator("[data-note-panel] footer");
  const remove = footer.getByRole("button", { name: "Delete", exact: true });
  const dialog = page.getByRole("alertdialog", { name: "Move this note to the trash?" });
  await remove.click();
  await expect(dialog).toContainText("You can restore it from the note library within 30 days.");
  // Cancel is where the focus starts, and Escape leaves the dialog, not the popup.
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(remove).toBeFocused();
  expect(await calls(page, "note_delete")).toEqual([]);
  expect(await calls(page, "note_panel_close")).toEqual([]);

  await footer.getByRole("button", { name: "App settings", exact: true }).click();
  await expect.poll(() => calls(page, "open_panel")).toEqual([{ panel: "settings" }]);

  // A failed delete closes the dialog and says why; the note stays.
  await page.evaluate(() => {
    const target = window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } };
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    let failed = false;
    target.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "note_delete" && !failed) { failed = true; throw new Error("injected_delete_error"); }
      return invoke(cmd, args);
    };
  });
  await remove.click();
  await dialog.getByRole("button", { name: "Move to trash", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("injected_delete_error");
  await expect(dialog).toHaveCount(0);
  await expect(remove).toBeFocused();
  expect(await calls(page, "note_panel_close")).toEqual([]);

  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Move to trash", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => calls(page, "note_delete")).toEqual([{ id: 1 }]);
  await expect.poll(() => calls(page, "note_panel_close")).toHaveLength(1);
});

for (const [what, change] of [["hidden", { visible: false }], ["deleted", { deletedAt: 5 }]] as const) {
  test(`the popup closes itself when its note is ${what} somewhere else`, async ({ page }) => {
    await openApp(page, "notepanel-1");
    // A change that leaves the note on screen only refreshes the popup.
    await page.evaluate(() => {
      const mock = (window as any).__mock;
      Object.assign(mock.note, { color: "blue", alwaysOnTop: true });
      mock.emit("note://changed", { id: 1 });
    });
    await expect(button(page, "Blue")).toHaveAttribute("aria-pressed", "true");
    await expect(placement(page).getByRole("button", { name: "On top", exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(await calls(page, "note_panel_close")).toEqual([]);
    // Another note's change is not this popup's business.
    const reads = (await calls(page, "note_get")).length;
    await page.evaluate((change) => {
      const mock = (window as any).__mock;
      Object.assign(mock.note, change);
      mock.emit("note://changed", { id: 2 });
    }, change);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect((await calls(page, "note_get")).length).toBe(reads);
    expect(await calls(page, "note_panel_close")).toEqual([]);
    // Bulk actions in the library announce themselves with id 0.
    await page.evaluate(() => (window as any).__mock.emit("note://changed", { id: 0 }));
    await expect.poll(() => calls(page, "note_panel_close")).toHaveLength(1);
    expect(await patches(page)).toEqual([]);
  });
}

test("a popup opened for a note that is no longer on screen closes at once", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { visible: false }, waitForView: false });
  await expect.poll(() => calls(page, "note_panel_close")).toHaveLength(1);
  await expect(page.locator("[data-note-panel] h1")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__mock.panelFits)).toEqual([]);
});

for (const fontSize of [13, 20]) {
  test(`${fontSize}px text: the popup reports the size it needs, and again when More opens or closes`, async ({ page }) => {
    const width = Math.round(332 * fontSize / 13);
    await page.setViewportSize({ width, height: 600 });
    await routeImages(page);
    await openApp(page, "notepanel-1", { fontSize, note: { bgHash: a }, settings: { noteBackgrounds: [a, b] } });
    const fits = () => page.evaluate(() => (window as any).__mock.panelFits as { width: number; height: number }[]);
    const needed = () => page.locator("[data-note-panel]").evaluate((panel) => {
      const parts = [panel.querySelector("header")!, panel.querySelector('[class*="_inner_"]')!, panel.querySelector("footer")!];
      return Math.ceil(parts.reduce((sum, part) => sum + part.getBoundingClientRect().height, 0)) + 1;
    });
    await expect.poll(async () => (await fits()).length).toBeGreaterThan(0);
    const closed = (await fits()).at(-1)!;
    expect(closed.width).toBe(width);
    expect(fontSize === 13 ? 332 : 511).toBe(width);
    expect(closed.height).toBe(await needed());
    // The reported size holds everything: nothing scrolls in a window of exactly that size.
    const fitsWithoutScrolling = async (size: { width: number; height: number }) => {
      await page.setViewportSize(size);
      const scroll = await page.locator('[data-note-panel] [class*="_scroll_"]').evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
      expect(scroll.scroll).toBeLessThanOrEqual(scroll.client + 1);
    };
    await fitsWithoutScrolling(closed);

    const reports = (await fits()).length;
    await openPanelMore(page);
    await expect.poll(async () => (await fits()).length).toBeGreaterThan(reports);
    const open = (await fits()).at(-1)!;
    expect(open.width).toBe(width);
    expect(open.height).toBeGreaterThan(closed.height + 100 * fontSize / 13);
    expect(open.height).toBe(await needed());
    await fitsWithoutScrolling(open);

    await button(page, "More").click();
    await expect.poll(async () => (await fits()).at(-1)).toEqual(closed);
    // The size is reported when it changes, not on every render.
    const settled = (await fits()).length;
    await button(page, "Blue").click();
    await expect(button(page, "Blue")).toHaveAttribute("aria-pressed", "true");
    expect((await fits()).length).toBe(settled);
  });
}

/** Everything expanded: custom colour, a gallery, several-image mode, More and a status line. */
async function openEverything(page: Page) {
  await page.locator('[class*="_swatches_"] button[aria-expanded]').click();
  await openPanelMore(page);
  await page.locator('[class*="_tiles_"] button').nth(4).click();
  await expect(page.getByRole("status")).toBeVisible();
}

/** Layout defects of the popup at its current size, as readable strings. */
function layoutIssues(page: Page) {
  return page.locator("[data-note-panel]").evaluate((panel) => {
    const zoom = Number(document.documentElement.style.zoom || 1);
    const issues: string[] = [];
    const name = (el: Element) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)}"`;
    const scroll = panel.querySelector<HTMLElement>('[class*="_scroll_"]')!;
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth) issues.push("the page scrolls sideways");
    for (const box of [panel as HTMLElement, scroll]) if (box.scrollWidth > box.clientWidth + 1) issues.push(`${box.className} scrolls sideways`);

    const controls = [...panel.querySelectorAll<HTMLElement>("button, input")].filter((el) => el.getClientRects().length > 0);
    // Text that does not fit its box is cut off or runs under its neighbour.
    for (const el of panel.querySelectorAll<HTMLElement>("button, label, legend, p, h1, h2, small, output, span")) {
      if (!el.getClientRects().length || getComputedStyle(el).display === "inline") continue;
      if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) issues.push(`clipped text: ${name(el)}`);
    }
    for (const el of controls) {
      const scrolled = scroll.contains(el);
      if (scrolled) el.scrollIntoView({ block: "center" });
      const rect = el.getBoundingClientRect();
      if (rect.left < -0.5 || rect.right > window.innerWidth + 0.5) issues.push(`outside the window: ${name(el)}`);
      const frame = scrolled ? scroll.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      if (rect.top < frame.top - 0.5 || rect.bottom > frame.bottom + 0.5) issues.push(`cannot be scrolled into view: ${name(el)}`);
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!hit || !(el.contains(hit) || hit.contains(el) || hit.closest("label")?.contains(el))) issues.push(`covered: ${name(el)} by ${hit ? name(hit) : "nothing"}`);
    }
    scroll.scrollTop = 0;
    // Targets: a switch is operated through its whole row.
    const targets = controls.map((el) => (el.getAttribute("role") === "switch" ? el.closest("label")! : el));
    const boxes = targets.map((el) => { const r = el.getBoundingClientRect(); return { el, left: r.left / zoom, top: r.top / zoom, right: r.right / zoom, bottom: r.bottom / zoom }; });
    for (const [index, box] of boxes.entries()) {
      for (const other of boxes.slice(index + 1)) {
        // What has scrolled under the header or footer is not on screen with them.
        if (box.el.contains(other.el) || other.el.contains(box.el) || scroll.contains(box.el) !== scroll.contains(other.el)) continue;
        const overlapX = Math.min(box.right, other.right) - Math.max(box.left, other.left);
        const overlapY = Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top);
        if (overlapX > 0.5 && overlapY > 0.5) issues.push(`overlap: ${name(box.el)} and ${name(other.el)}`);
      }
      // WCAG 2.5.8: 24 by 24 CSS px, or a 24px circle of its own that touches no other target.
      if (box.right - box.left >= 23.98 && box.bottom - box.top >= 23.98) continue;
      const cx = (box.left + box.right) / 2, cy = (box.top + box.bottom) / 2;
      for (const other of boxes) {
        if (other === box || box.el.contains(other.el) || other.el.contains(box.el) || scroll.contains(box.el) !== scroll.contains(other.el)) continue;
        const dx = Math.max(other.left - cx, 0, cx - other.right), dy = Math.max(other.top - cy, 0, cy - other.bottom);
        if (Math.hypot(dx, dy) < 12) issues.push(`small target without spacing: ${name(box.el)} (${(box.right - box.left).toFixed(1)}x${(box.bottom - box.top).toFixed(1)}) near ${name(other.el)}`);
      }
    }
    return issues;
  });
}

/** WCAG contrast of every piece of text in the popup against what is painted behind it. */
function textContrast(page: Page) {
  return page.locator("[data-note-panel]").evaluate((panel) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const rgba = (color: string): number[] => {
      const plain = color.match(/^rgba?\(([^)]+)\)$/);
      if (plain) { const n = plain[1].split(/[\s,/]+/).filter(Boolean).map(Number); return [n[0], n[1], n[2], n[3] ?? 1]; }
      const srgb = color.match(/^color\(srgb ([^)]+)\)$/);
      if (srgb) { const n = srgb[1].split(/[\s/]+/).filter(Boolean).map(Number); return [n[0] * 255, n[1] * 255, n[2] * 255, n[3] ?? 1]; }
      context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1);
      const data = context.getImageData(0, 0, 1, 1).data;
      return [data[0], data[1], data[2], data[3] / 255];
    };
    const over = (top: number[], bottom: number[]) => top.slice(0, 3).map((value, index) => value * top[3] + bottom[index] * (1 - top[3]));
    const luminance = (rgb: number[]) => rgb.map((value) => value / 255).map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
    const ratio = (first: number[], second: number[]) => {
      const light = Math.max(luminance(first), luminance(second)), dark = Math.min(luminance(first), luminance(second));
      return (light + 0.05) / (dark + 0.05);
    };
    /** The opaque colour behind an element: every translucent layer up to the window, composited. */
    const backdrop = (el: Element) => {
      const layers: number[][] = [];
      for (let node: Element | null = el; node; node = node.parentElement) {
        const layer = rgba(getComputedStyle(node).backgroundColor);
        if (layer[3] > 0) layers.push(layer);
        if (layer[3] >= 1) break;
      }
      // The native window behind a transparent page is the panel colour itself; white is the harsher guess for light text.
      let color = [255, 255, 255];
      for (const layer of layers.reverse()) color = over(layer, color);
      return color;
    };
    const opacity = (el: Element) => {
      let value = 1;
      for (let node: Element | null = el; node; node = node.parentElement) value *= Number(getComputedStyle(node).opacity);
      return value;
    };
    const results: { text: string; ratio: number; color: string; background: string }[] = [];
    const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node.parentElement!;
      if (!node.textContent?.trim() || seen.has(el) || !el.getClientRects().length) continue;
      seen.add(el);
      // Unavailable controls are exempt.
      if (el.closest(":disabled")) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden") continue;
      const background = backdrop(el);
      const ink = rgba(style.color);
      const color = over([ink[0], ink[1], ink[2], ink[3] * opacity(el)], background);
      results.push({ text: node.textContent.trim().slice(0, 40), ratio: ratio(color, background), color: style.color, background: `rgb(${background.map(Math.round).join(", ")})` });
    }
    for (const input of panel.querySelectorAll<HTMLInputElement>('input[type="text"]')) {
      const background = backdrop(input);
      const ink = rgba(getComputedStyle(input).color);
      results.push({ text: `field ${input.value}`, ratio: ratio(over([ink[0], ink[1], ink[2], ink[3] * opacity(input)], background), background), color: getComputedStyle(input).color, background: `rgb(${background.map(Math.round).join(", ")})` });
    }
    // The tick on the selected colour, and the tick on a selected thumbnail.
    for (const mark of panel.querySelectorAll<SVGElement>('[class*="_swatches_"] button[aria-pressed="true"] svg, [class*="_thumbCheck_"] svg')) {
      const holder = mark.parentElement!;
      const background = backdrop(holder);
      results.push({ text: `tick on ${holder.getAttribute("aria-label") ?? "thumbnail"}`, ratio: ratio(over(rgba(getComputedStyle(mark).stroke), background), background), color: getComputedStyle(mark).stroke, background: `rgb(${background.map(Math.round).join(", ")})` });
    }
    return results;
  });
}

for (const fontSize of [13, 20]) for (const mode of ["light", "dark"] as const) for (const language of ["en", "ko"]) {
  test(`${fontSize}px ${mode} ${language}: nothing overflows, is clipped or is hard to read`, async ({ page }, testInfo) => {
    const size = fontSize === 13 ? { width: 332, height: 600 } : { width: 511, height: 700 };
    await page.setViewportSize(size);
    await page.emulateMedia({ colorScheme: mode });
    await routeImages(page);
    await openApp(page, "notepanel-1", {
      fontSize, mode, note: { color: "green", bgHash: a, bgChoices: [a, b], alwaysOnTop: true },
      settings: { language, resolvedLanguage: language, noteBackgrounds: [a, b, c] },
    });
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    if (mode === "dark") await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("[data-note-panel] h1")).toHaveText(language === "ko" ? "이 메모 설정" : "This note");
    expect(await layoutIssues(page), "as opened").toEqual([]);
    await openEverything(page);
    await page.screenshot({ path: testInfo.outputPath("popup.png") });
    expect(await layoutIssues(page), "with everything open").toEqual([]);
    const contrast = await textContrast(page);
    await testInfo.attach("contrast.json", { body: JSON.stringify(contrast, null, 2), contentType: "application/json" });
    expect(contrast.length).toBeGreaterThan(30);
    expect(contrast.filter((entry) => entry.ratio < 4.5)).toEqual([]);
    // The delete question fits the window with both answers in reach.
    await page.locator("[data-note-panel] footer button").first().click();
    const question = page.getByRole("alertdialog");
    for (const answer of await question.getByRole("button").all()) await answer.click({ trial: true });
    expect(await question.evaluate((dialog) => {
      const box = dialog.getBoundingClientRect();
      return box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 0.5 && box.bottom <= innerHeight + 0.5 && dialog.scrollWidth <= dialog.clientWidth + 1;
    })).toBe(true);
    expect((await textContrast(page)).filter((entry) => entry.ratio < 4.5)).toEqual([]);
    await page.keyboard.press("Escape");
    // An error is as readable as a confirmation.
    await page.evaluate(() => { (window as any).__mock.matchSize = "noRoom"; });
    await page.locator('[class*="_tiles_"] button').nth(4).click();
    await expect(page.getByRole("alert")).toBeVisible();
    expect(await layoutIssues(page), "with an error").toEqual([]);
    expect((await textContrast(page)).filter((entry) => entry.ratio < 4.5)).toEqual([]);
  });
}

for (const appearance of [
  { theme: "fluent", mode: "light" as const }, { theme: "fluent", mode: "dark" as const },
  ...["paper", "neon", "aurora", "pop"].map((theme) => ({ theme, mode: "light" as const })),
]) {
  test(`${appearance.theme} ${appearance.mode}: the tick on the selected colour is readable on every paper colour`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: appearance.mode });
    await openApp(page, "notepanel-1", appearance);
    const tick = async (name: string) => {
      const swatch = button(page, name);
      await expect(swatch).toHaveAttribute("aria-pressed", "true");
      return (await textContrast(page)).filter((entry) => entry.text.startsWith("tick on "));
    };
    for (const name of ["Yellow", "Blue", "Pink", "Green", "Purple", "Gray"]) {
      await button(page, name).click();
      const [measured, ...rest] = await tick(name);
      expect(rest).toEqual([]);
      expect(measured.ratio, `${name}: ${measured.color} on ${measured.background}`).toBeGreaterThanOrEqual(4.5);
    }
    // A colour of one's own can be dark or light.
    for (const hex of ["#031523", "#FFCC99"]) {
      await page.evaluate((color) => (window as any).__TAURI_INTERNALS__.invoke("note_patch", { id: 1, patch: { color } }), hex);
      const [measured] = await tick("Pick another color");
      expect(measured.ratio, `${hex}: ${measured.color} on ${measured.background}`).toBeGreaterThanOrEqual(4.5);
    }
  });
}

test("Tab reaches every control in reading order, and Space toggles a switch", async ({ page }) => {
  await routeImages(page);
  await openApp(page, "notepanel-1", { note: { bgHash: a }, settings: { noteBackgrounds: [a, b] } });
  await button(page, "Pick another color").click();
  await openPanelMore(page);
  // Start from the top of the window, as when the popup opens.
  await page.getByRole("heading", { level: 1 }).click();
  const focused = () => page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    const labelled = el.getAttribute("aria-labelledby");
    return el.getAttribute("aria-label") ?? (labelled ? document.getElementById(labelled)?.textContent : null)
      ?? (el.id ? document.querySelector(`label[for="${el.id}"]`)?.textContent : null) ?? el.textContent!.trim();
  });
  const expected = [
    "Close",
    "Yellow", "Blue", "Pink", "Green", "Purple", "Gray", "Pick another color",
    "Open Custom color color picker", "Custom color", "Apply",
    "None", "Saved background 1", "Saved background 2", "Choose image file…",
    "Paper strength", "More",
    "Show text only", "Top", "Center", "Bottom", "Blur the background image slightly", "Pick several and use one at random", "Lock this look",
    "Use the clipboard image as background", "Use this look for new notes", "Apply this background to all notes",
    "Normal", "On top", "Desktop",
    "New note", "Copy text", "Add file icons", "Add folder icons", "Match size", "Hide", "Open the note library",
    "Delete", "App settings",
  ];
  const order: (string | null | undefined)[] = [];
  for (let index = 0; index < expected.length; index++) {
    await page.keyboard.press("Tab");
    order.push(await focused());
    // Focus is visible, and the focused control is on screen.
    const ring = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      const style = getComputedStyle(el), rect = el.getBoundingClientRect();
      return { outline: style.outlineStyle !== "none" && parseFloat(style.outlineWidth) >= 2, visible: rect.top >= 0 && rect.bottom <= window.innerHeight };
    });
    expect(ring, expected[index]).toEqual({ outline: true, visible: true });
  }
  expect(order).toEqual(expected);
  // Nothing in the popup is left out of the Tab order.
  expect(await page.locator("[data-note-panel]").evaluate((panel) =>
    [...panel.querySelectorAll<HTMLElement>("button, input")].filter((el) => !el.matches(":disabled") && el.getClientRects().length > 0 && el.tabIndex >= 0).length)).toBe(expected.length);
  await page.keyboard.press("Shift+Tab");
  expect(await focused()).toBe("Delete");

  const textOnly = toggle(page, "Show text only");
  await textOnly.focus();
  await page.keyboard.press("Space");
  await expect(textOnly).toBeChecked();
  await expect.poll(() => patches(page)).toEqual([{ bgTransparent: true }]);
  // The switch keeps focus through the save, so Space can undo it straight away.
  await expect(textOnly).toBeFocused();
  await page.keyboard.press("Space");
  await expect(textOnly).not.toBeChecked();
  await expect.poll(() => patches(page)).toEqual([{ bgTransparent: true }, { bgTransparent: false }]);
});

test("while a change is being saved the popup is busy and takes no second change", async ({ page }) => {
  await openApp(page, "notepanel-1", { note: { color: "yellow" } });
  await holdCommand(page, "note_patch");
  await button(page, "Blue").click();
  await expect.poll(() => heldCommands(page, "note_patch")).toBe(1);
  await expect(page.locator("[data-note-panel]")).toHaveAttribute("aria-busy", "true");
  for (const name of ["Pink", "On top", "New note", "Hide", "Delete"]) await expect(button(page, name)).toBeDisabled();
  await expect(paper(page)).toBeDisabled();
  // Closing never waits for a save.
  await expect(button(page, "Close")).toBeEnabled();
  await button(page, "Pink").dispatchEvent("click");
  expect(await heldCommands(page, "note_patch")).toBe(1);
  await releaseCommand(page, "note_patch");
  await expect(page.locator("[data-note-panel]")).toHaveAttribute("aria-busy", "false");
  await expect(button(page, "Blue")).toHaveAttribute("aria-pressed", "true");
  await expect(button(page, "Pink")).toBeEnabled();
  expect(await patches(page)).toEqual([{ color: "blue" }]);
});
