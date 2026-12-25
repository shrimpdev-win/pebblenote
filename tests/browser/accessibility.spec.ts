import { test, expect, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { noteSettingsButton, openApp, openPanelMore } from "./mock";

const axControls = async (page: Page, roles: string[]) => {
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  await cdp.detach();
  return nodes.filter((node) => !node.ignored && roles.includes(node.role?.value)).map((node) => ({ role: node.role?.value as string, name: node.name?.value as string, properties: node.properties }));
};
const state = (name: string, value: unknown) => expect.arrayContaining([expect.objectContaining({ name, value: expect.objectContaining({ value }) })]);

test("note icons expose names and selected states in the Chromium accessibility tree", async ({ page }, testInfo) => {
  const hash = "a".repeat(64);
  const doc = JSON.stringify({ type: "doc", content: [{ type: "image", attrs: { src: `http://mmblob.localhost/orig/${hash}`, alt: "Example" } }, { type: "paragraph", content: [{ type: "text", text: "Example note" }] }] });
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jULsAAAAASUVORK5CYII=", "base64") }));
  await openApp(page, "note-1", { note: { doc, bgHash: hash, alwaysOnTop: true } });
  await page.locator(".tiptap").click();
  await expect(page.getByRole("textbox", { name: "Type a note…", exact: true })).toBeVisible();
  const snapshots: Record<string, unknown> = {};
  const snapshot = async (phase: string) => {
    const controls = await axControls(page, ["button", "group", "listbox", "option", "checkbox", "slider"]);
    snapshots[phase] = controls;
    return controls;
  };
  const initial = await snapshot("initial");
  const names = initial.map((node) => node.name);
  const settingsName = "Settings for this note (colour, background, placement)";
  expect(names).toEqual(expect.arrayContaining([settingsName, "Hide (you can reopen it from the library)", "Bold (Ctrl+B)", "Italic (Ctrl+I)", "Underline (Ctrl+U)", "Strikethrough (Ctrl+Shift+X)", "Checklist (Ctrl+Shift+9)"]));
  expect(names.filter((name) => ["✕", "B", "⋯", "Settings", "On top"].includes(name))).toEqual([]);
  // The bar has exactly four controls; the "On top" chip is a label, not one of them.
  expect(await page.locator("[data-note-surface] > [data-tauri-drag-region]").getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label"))))
    .toEqual(["Lock editing", "Open the note library (all notes, hidden notes)", settingsName, "Hide (you can reopen it from the library)"]);
  expect(initial.find((node) => node.name === settingsName)?.properties).toEqual(state("expanded", false));
  await noteSettingsButton(page).press("Space");
  await expect(noteSettingsButton(page)).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("button", { name: "Bold (Ctrl+B)", exact: true }).click();
  await expect(page.getByRole("button", { name: "Bold (Ctrl+B)", exact: true })).toHaveAttribute("aria-pressed", "true");
  const selected = await snapshot("selected");
  expect(selected.find((node) => node.name === settingsName)?.properties).toEqual(state("expanded", true));
  expect(selected.find((node) => node.name === "Bold (Ctrl+B)")?.properties).toEqual(state("pressed", "true"));

  await page.getByRole("button", { name: "Text color / Highlight", exact: true }).click();
  await expect(page.getByRole("button", { name: "Text color / Highlight", exact: true })).toHaveAttribute("aria-expanded", "true");
  const colors = await snapshot("text-colors");
  expect(colors.map((node) => node.name)).toEqual(expect.arrayContaining(["Text color: Black", "Text color: Red", "Text color: Orange", "Text color: Green", "Text color: Blue", "Text color: Purple", "Text color: Pink", "Text color: Gray", "Text color: White", "Clear text color"]));
  await page.keyboard.press("Escape");
  await page.locator(".tiptap img").click({ button: "right" });
  const imageActions = await snapshot("image-actions");
  expect(imageActions.map((node) => node.name)).toEqual(expect.arrayContaining(["Set as background", "Move to background (remove from text)"]));
  const evidence = JSON.stringify(snapshots, null, 2);
  await testInfo.attach("note-accessibility.json", { body: evidence, contentType: "application/json" });
  await writeFile(testInfo.outputPath("note-accessibility.json"), evidence);
});

test("the note settings popup exposes names, groups and states in the Chromium accessibility tree", async ({ page }, testInfo) => {
  const hash = "a".repeat(64);
  await page.setViewportSize({ width: 332, height: 720 });
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jULsAAAAASUVORK5CYII=", "base64") }));
  await openApp(page, "notepanel-1", { note: { bgHash: hash, alwaysOnTop: true }, settings: { noteBackgrounds: [hash] } });
  const roles = ["heading", "button", "group", "switch", "slider", "checkbox"];
  const snapshots: Record<string, unknown> = {};
  const snapshot = async (phase: string) => {
    const controls = await axControls(page, roles);
    snapshots[phase] = controls;
    return controls;
  };
  const named = (nodes: Awaited<ReturnType<typeof snapshot>>, role: string) => nodes.filter((node) => node.role === role).map((node) => node.name);
  const find = (nodes: Awaited<ReturnType<typeof snapshot>>, role: string, name: string) => nodes.find((node) => node.role === role && node.name === name);

  const initial = await snapshot("initial");
  // The flat tree is not in reading order (note-panel.spec checks the Tab order), so compare the sets.
  expect(named(initial, "heading").sort()).toEqual(["This note", "Look", "Placement", "Actions"].sort());
  expect(named(initial, "group")).toEqual(expect.arrayContaining(["Paper colour", "Background image", "Placement"]));
  expect(named(initial, "button").sort()).toEqual([
    "Close", "Yellow", "Blue", "Pink", "Green", "Purple", "Gray", "Pick another colour",
    "None", "Saved background 1", "Choose image file…", "More",
    "Normal", "On top", "Desktop",
    "New note", "Copy text", "Add file icons", "Add folder icons", "Match size", "Hide", "Open the note library",
    "Delete", "App settings",
  ].sort());
  // No control is named by a bare glyph, and switches are not announced as checkboxes.
  expect(initial.filter((node) => !node.name || ["✕", "+", "✓", "⋯"].includes(node.name))).toEqual([]);
  expect(named(initial, "checkbox")).toEqual([]);
  expect(find(initial, "button", "Yellow")?.properties).toEqual(state("pressed", "true"));
  expect(find(initial, "button", "Blue")?.properties).toEqual(state("pressed", "false"));
  expect(find(initial, "button", "Saved background 1")?.properties).toEqual(state("pressed", "true"));
  expect(find(initial, "button", "None")?.properties).toEqual(state("pressed", "false"));
  expect(find(initial, "button", "On top")?.properties).toEqual(state("pressed", "true"));
  expect(find(initial, "button", "More")?.properties).toEqual(state("expanded", false));
  expect(find(initial, "button", "Pick another colour")?.properties).toEqual(state("expanded", false));

  // One slider: over an image it is the paper tint.
  const paper = page.getByRole("slider", { name: "Paper strength", exact: true });
  await expect(paper).toHaveAttribute("min", "0");
  await expect(paper).toHaveAttribute("max", "100");
  await expect(paper).toHaveAttribute("step", "1");
  await expect(paper).toHaveValue("82");
  await expect(paper).toHaveAttribute("aria-valuetext", "82%");
  expect(find(initial, "slider", "Paper strength")).toBeTruthy();
  await paper.press("End");
  await expect(paper).toHaveValue("100");
  await expect(paper).toHaveAttribute("aria-valuetext", "100%");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.bgTint)).toBe(100);
  await expect(paper).toBeEnabled();

  await openPanelMore(page);
  const more = await snapshot("more");
  expect(find(more, "button", "More")?.properties).toEqual(state("expanded", true));
  expect(named(more, "switch").sort()).toEqual(["Blur the background image slightly", "Lock this look", "Show text only"]);
  for (const name of named(more, "switch")) expect(find(more, "switch", name)?.properties).toEqual(state("checked", "false"));
  expect(named(more, "group")).toEqual(expect.arrayContaining(["Background image position"]));
  expect(named(more, "button")).toEqual(expect.arrayContaining(["Top", "Center", "Bottom", "Use the clipboard image as background", "Use this look for new notes", "Apply this background to all notes"]));
  expect(find(more, "button", "Center")?.properties).toEqual(state("pressed", "true"));
  await expect(page.getByRole("switch", { name: "Show text only", exact: true })).toHaveAccessibleDescription("Hides the paper and background, leaving only the text.");
  await expect(page.getByRole("switch", { name: "Lock this look", exact: true })).toHaveAccessibleDescription(/leaves this note unchanged/);
  await expect(page.getByRole("group", { name: "Placement", exact: true })).toHaveAccessibleDescription("Stays visible above your other windows.");

  await page.getByRole("switch", { name: "Lock this look", exact: true }).press("Space");
  await expect(page.getByRole("switch", { name: "Lock this look", exact: true })).toBeChecked();
  await page.getByRole("button", { name: "Pick another colour", exact: true }).click();
  const custom = await snapshot("custom-colour");
  expect(find(custom, "switch", "Lock this look")?.properties).toEqual(state("checked", "true"));
  expect(find(custom, "button", "Pick another colour")?.properties).toEqual(state("expanded", true));
  expect(named(custom, "group")).toEqual(expect.arrayContaining(["Custom color"]));
  expect(named(custom, "button")).toEqual(expect.arrayContaining(["Apply"]));
  await expect(page.getByRole("textbox", { name: "Custom color", exact: true })).toBeVisible();

  const evidence = JSON.stringify(snapshots, null, 2);
  await testInfo.attach("note-panel-accessibility.json", { body: evidence, contentType: "application/json" });
  await writeFile(testInfo.outputPath("note-panel-accessibility.json"), evidence);
});

test("Fluent dark primary button has readable actual computed colors", async ({ page }, testInfo) => {
  await openApp(page, "library", { theme: "fluent", mode: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const measurement = await page.getByRole("button", { name: "New note", exact: true }).evaluate((button) => {
    const style = getComputedStyle(button);
    const channels = (color: string) => color.match(/[\d.]+/g)!.map(Number).slice(0, 3);
    const luminance = (rgb: number[]) => rgb.map((v) => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; }).reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
    const a = luminance(channels(style.color)), b = luminance(channels(style.backgroundColor));
    return { foreground: style.color, background: style.backgroundColor, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
  });
  expect(measurement.ratio).toBeGreaterThanOrEqual(4.5);
  await writeFile(testInfo.outputPath("fluent-dark-button-contrast.json"), JSON.stringify(measurement, null, 2));
  await testInfo.attach("fluent-dark-button-contrast.json", { body: JSON.stringify(measurement), contentType: "application/json" });
});
