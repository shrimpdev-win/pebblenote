import { expect, test, type Locator } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { noteSettingsButton, openApp } from "./mock";

function rgba(value: string): number[] {
  if (value.startsWith("#")) return [...value.slice(1).match(/../g)!.map((part) => parseInt(part, 16)), 1];
  const channels = value.match(/[\d.]+/g)!.map(Number);
  return [...channels.slice(0, 3), channels[3] ?? 1];
}
function over(foreground: number[], background: number[]) {
  return foreground.slice(0, 3).map((value, index) => value * foreground[3] + background[index] * (1 - foreground[3]));
}
function luminance(rgb: number[]) {
  return rgb.slice(0, 3).map((value) => value / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
}
async function contrastOn(element: Locator, underlying: string, pseudo?: string) {
  const paint = await element.evaluate((node, pseudo) => {
    const css = getComputedStyle(node, pseudo);
    return { color: css.color, background: css.backgroundColor, image: css.backgroundImage, opacity: css.opacity };
  }, pseudo);
  let background = over(rgba(paint.background), rgba(underlying));
  if (paint.image !== "none") {
    // The protected hover surface uses two identical stops over an opaque base.
    // Refuse to infer contrast for arbitrary gradients or user images.
    const colors = paint.image.match(/rgba?\([^)]+\)/g) ?? [];
    expect(colors.length, paint.image).toBe(2);
    expect(colors[0]).toBe(colors[1]);
    background = over(rgba(colors[0]), background);
  }
  const text = over([...over(rgba(paint.color), background), Number(paint.opacity)], rgba(underlying));
  background = over([...background, Number(paint.opacity)], rgba(underlying));
  const light = Math.max(luminance(text), luminance(background));
  const dark = Math.min(luminance(text), luminance(background));
  return { ...paint, underlying, compositedBackground: background, ratio: (light + 0.05) / (dark + 0.05) };
}

/** The opaque colour actually painted behind an element: its ancestors' backgrounds, composited. */
const backdrop = (element: Locator) => element.evaluate((node) => {
  const layers: number[][] = [];
  for (let current = node.parentElement; current; current = current.parentElement) {
    const channels = getComputedStyle(current).backgroundColor.match(/[\d.]+/g)!.map(Number);
    const alpha = channels[3] ?? 1;
    if (alpha > 0) layers.push([channels[0], channels[1], channels[2], alpha]);
    if (alpha === 1) break;
  }
  const base = layers.at(-1)?.[3] === 1 ? layers.pop()!.slice(0, 3) : [255, 255, 255];
  const painted = layers.reverse().reduce((under, layer) => layer.slice(0, 3).map((value, index) => value * layer[3] + under[index] * (1 - layer[3])), base);
  return `rgb(${painted.map(Math.round).join(", ")})`;
});

for (const theme of ["fluent", "neon", "aurora"]) {
  test(`${theme}: invalid custom note colors stay readable in the settings popup and on the toolbar's color popup`, async ({ page }, testInfo) => {
    await page.emulateMedia({ colorScheme: "dark" });
    // The paper colour is picked in the note's settings popup, which follows the app's theme.
    await page.setViewportSize({ width: 332, height: 600 });
    await openApp(page, "notepanel-1", { theme, mode: "dark" });
    await page.getByRole("button", { name: "Pick another color", exact: true }).click();
    const picker = page.locator("[data-note-panel]").getByRole("group", { name: "Custom color", exact: true });
    await picker.getByRole("textbox", { name: "Custom color", exact: true }).fill("#nope");
    const error = picker.locator('[id$="-invalid"]');
    await expect(error).toBeVisible();
    await expect(picker.getByRole("textbox", { name: "Custom color", exact: true })).toHaveAttribute("aria-invalid", "true");
    const menu = await contrastOn(error, await backdrop(error));
    // The note toolbar's popups follow the app's theme, like the settings popup, not the paper.
    await page.setViewportSize({ width: 900, height: 640 });
    await openApp(page, "note-1", { theme, mode: "dark" });
    await page.getByRole("button", { name: "Text color / Highlight", exact: true }).click();
    const popup = page.locator("#note-toolbar-color");
    const surface = await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.background = "var(--panel-solid)";
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    await expect(popup).toHaveCSS("background-color", surface);
    await popup.getByRole("textbox", { name: "Custom color", exact: true }).fill("#nope");
    const textError = popup.locator('[id$="-invalid"]');
    await expect(textError).toBeVisible();
    const text = await contrastOn(textError, await backdrop(textError));
    await writeFile(testInfo.outputPath("contrast.json"), JSON.stringify({ menu, text }, null, 2));
    expect.soft(menu.ratio).toBeGreaterThanOrEqual(4.5);
    expect.soft(text.ratio).toBeGreaterThanOrEqual(4.5);
  });
}

for (const scenario of [{ theme: "fluent", image: "#000000" }, { theme: "aurora", image: "#FFFFFF" }]) {
  test(`${scenario.theme}: removing a background stays legible while hovering over a ${scenario.image} image`, async ({ page }, testInfo) => {
    const hash = "a".repeat(64);
    await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="${scenario.image}"/></svg>` }));
    await openApp(page, "settings", { theme: scenario.theme, settings: { noteBackgrounds: [hash] } });
    await page.getByRole("button", { name: "Notes", exact: true }).click();
    const remove = page.getByRole("button", { name: /^Remove: / });
    await expect(remove).toHaveCount(1);
    await remove.hover();
    const result = await contrastOn(remove, scenario.image);
    await writeFile(testInfo.outputPath("contrast.json"), JSON.stringify(result, null, 2));
    expect(result.ratio).toBeGreaterThanOrEqual(4.5);
  });
}

for (const scenario of [{ theme: "fluent", background: "#111111" }, { theme: "neon", background: "#FFFFFF" }]) {
  test(`${scenario.theme}: the paused warning stays readable on custom ${scenario.background} clipboard paper`, async ({ page }, testInfo) => {
    await openApp(page, "flyout", { theme: scenario.theme, settings: { clipboardColors: { background: scenario.background } } });
    await page.evaluate(() => {
      const target = window as any;
      const invoke = target.__TAURI_INTERNALS__.invoke;
      target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
        const result = await invoke(cmd, args);
        return cmd === "clips_stats" ? { ...result, capturePaused: true } : result;
      };
      target.__mock.emit("capture://paused", { paused: true });
    });
    const warning = page.getByRole("status").filter({ has: page.getByRole("button", { name: "Resume", exact: true }) });
    await expect(warning).toBeVisible();
    const result = await contrastOn(warning, scenario.background);
    await writeFile(testInfo.outputPath("contrast.json"), JSON.stringify(result, null, 2));
    expect(result.ratio).toBeGreaterThanOrEqual(4.5);
  });
}

for (const custom of [{ name: "automatic", colors: {} }, { name: "explicit text", colors: { text: "#000000" } }, { name: "explicit accent", colors: { accent: "#000000" } }]) {
test(`${custom.name} clipboard colors keep system surfaces readable on middle gray paper`, async ({ page }, testInfo) => {
  await openApp(page, "flyout", { settings: { clipboardColors: { background: "#777777", ...custom.colors } } });
  const metadata = page.locator("#clip-1").locator('[class*="metaText"]').first();
  const summary = await contrastOn(metadata, "#777777");
  await page.getByRole("listbox").focus();
  await expect(page.locator("#clip-1")).toHaveAttribute("aria-selected", "true");
  const selected = await contrastOn(metadata, await page.locator("#clip-1").evaluate((node) => getComputedStyle(node).backgroundColor));
  const selectedTab = await contrastOn(page.getByRole("tab", { selected: true }), "#777777");
  await page.keyboard.press("Shift+F10");
  const remove = page.getByRole("menuitem", { name: /Delete/ });
  const destructive = await contrastOn(remove, "#777777");
  await page.mouse.move(0, 0);
  await remove.hover();
  const removeBox = (await remove.boundingBox())!;
  await page.mouse.move(removeBox.x + removeBox.width / 2 + 2, removeBox.y + removeBox.height / 2);
  await expect(remove).toBeFocused();
  const destructiveHover = await contrastOn(remove, "#777777");
  const results = { summary, selected, selectedTab, destructive, destructiveHover };
  await writeFile(testInfo.outputPath("contrast.json"), JSON.stringify(results, null, 2));
  for (const [name, result] of Object.entries(results)) expect.soft(result.ratio, name).toBeGreaterThanOrEqual(4.5);
  const tokens = await page.locator("html").evaluate((node) => {
    const css = getComputedStyle(node);
    return { text: css.getPropertyValue("--text").trim(), accent: css.getPropertyValue("--accent").trim() };
  });
  for (const [token, value] of Object.entries(custom.colors)) expect(tokens[token as keyof typeof tokens]).toBe(value);
});
}

test("automatic note controls and formatted content stay readable on middle gray paper", async ({ page }, testInfo) => {
  const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
  const doc = JSON.stringify({ type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: "Inline code", marks: [{ type: "code" }] }] },
    { type: "codeBlock", content: [{ type: "text", text: "Code block" }] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [paragraph("Completed task")] }] },
    { type: "blockquote", content: [paragraph("Quoted text")] },
  ] });
  await openApp(page, "note-1", { note: { color: "#777777", doc, alwaysOnTop: true } });
  const editor = page.locator(".tiptap");
  const results: Record<string, Awaited<ReturnType<typeof contrastOn>>> = {};
  results.completed = await contrastOn(editor.locator('li[data-checked="true"] > div'), "#777777");
  results.quote = await contrastOn(editor.locator("blockquote"), "#777777");
  results.inlineCode = await contrastOn(editor.locator("p > code"), "#777777");
  const block = editor.locator("pre");
  results.block = await contrastOn(block, "#777777");
  results.blockCode = await contrastOn(block.locator("code"), await block.evaluate((node) => getComputedStyle(node).backgroundColor));
  const title = page.getByRole("textbox", { name: "Title", exact: true });
  results.placeholder = await contrastOn(title, "#777777", "::placeholder");
  await title.hover();
  results.titleHover = await contrastOn(title, "#777777");
  // The bar's controls: the Settings button (resting, hovered, and while its popup is open),
  // the Hide button, and the chip that says the note is kept on top.
  const settings = noteSettingsButton(page);
  await expect(settings).toHaveText("Settings");
  results.barRest = await contrastOn(settings, "#777777");
  await settings.hover();
  results.barHover = await contrastOn(settings, "#777777");
  await settings.click();
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  results.barActive = await contrastOn(settings, "#777777");
  const hide = page.getByRole("button", { name: "Hide (you can reopen it from the library)", exact: true });
  await hide.hover();
  results.barHideHover = await contrastOn(hide, "#777777");
  const chip = page.locator('[data-note-place="top"]');
  await expect(chip).toHaveText("On top");
  results.barChip = await contrastOn(chip, "#777777");
  const bold = page.getByRole("button", { name: "Bold (Ctrl+B)", exact: true });
  await bold.hover();
  await expect(page.locator('[class*="toolbar_"]').first()).toHaveCSS("opacity", "1");
  results.toolbarHover = await contrastOn(bold, "#777777");
  await bold.click();
  await expect(bold).toHaveAttribute("aria-pressed", "true");
  results.toolbarActive = await contrastOn(bold, "#777777");
  await page.getByRole("button", { name: "Font size: 14", exact: true }).click();
  const option = page.locator("#note-toolbar-size").getByRole("option").first();
  await option.hover();
  results.popup = await contrastOn(option, await backdrop(option));
  await writeFile(testInfo.outputPath("contrast.json"), JSON.stringify(results, null, 2));
  for (const [name, result] of Object.entries(results)) expect.soft(result.ratio, name).toBeGreaterThanOrEqual(4.5);
});

for (const visible of [true, false]) {
  test(`library middle gray previews, dates and ${visible ? "visible" : "hidden"} badges remain readable`, async ({ page }, testInfo) => {
    await openApp(page, "library", { note: { color: "#777777", contentText: "A readable preview", visible } });
    const card = page.getByRole("article", { name: "Active note", exact: true });
    const results = {
      preview: await contrastOn(card.locator("p"), "#777777"),
      date: await contrastOn(card.locator("footer > span").first(), "#777777"),
      badge: await contrastOn(card.locator("footer > span").nth(1), "#777777"),
    };
    await writeFile(testInfo.outputPath("contrast.json"), JSON.stringify(results, null, 2));
    for (const [name, result] of Object.entries(results)) expect.soft(result.ratio, name).toBeGreaterThanOrEqual(4.5);
  });
}

test("Neon highlights stay readable and preserve explicit text colors", async ({ page }, testInfo) => {
  const doc = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [
    { type: "text", text: "Automatic highlight", marks: [{ type: "highlight" }] },
    { type: "text", text: " " },
    { type: "text", text: "Explicit highlight", marks: [{ type: "textStyle", attrs: { fontFamily: "Arial", fontSize: "16px", color: "#13579B" } }, { type: "highlight" }] },
  ] }] });
  await openApp(page, "note-1", { theme: "neon", note: { doc } });
  const automatic = page.locator(".tiptap mark").filter({ hasText: "Automatic highlight" });
  const explicit = page.locator(".tiptap mark").filter({ hasText: "Explicit highlight" });
  const result = await contrastOn(automatic, "#FFFFFF");
  await writeFile(testInfo.outputPath("contrast.json"), JSON.stringify(result, null, 2));
  expect.soft(result.ratio).toBeGreaterThanOrEqual(4.5);
  await expect(explicit).toHaveCSS("color", "rgb(19, 87, 155)");
});
