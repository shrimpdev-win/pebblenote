import { expect, test, type Page } from "@playwright/test";
import { applyToExisting, openAdvancedSettings, openApp } from "./mock";

async function backgroundSettings(page: Page) {
  await page.getByRole("button", { name: "Notes", exact: true }).click();
}

async function changeColors(page: Page, clipboardColors: object) {
  await page.evaluate((colors) => {
    const mock = (window as any).__mock;
    mock.settings.clipboardColors = colors;
    mock.emit("settings://changed", { ...mock.settings });
  }, clipboardColors);
}

async function themeTokens(page: Page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const css = getComputedStyle(root);
    return Object.fromEntries([
      "--panel-bg", "--panel-solid", "--card", "--input-bg", "--code-bg", "--text",
      "--sub", "--line", "--line-strong", "--panel-border", "--kbd-border", "--hover",
      "--accent", "--accent-soft", "--on-accent", "--danger-text", "color-scheme",
    ].map((key) => [key, css.getPropertyValue(key).trim()]));
  });
}

async function clipboardColorSettings(page: Page) {
  await page.getByRole("button", { name: "Clipboard history", exact: true }).click();
  await openAdvancedSettings(page);
}

async function customNoteColor(page: Page) {
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await page.getByText("Choose another color…", { exact: true }).click();
}

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
  test(`${theme}: custom clipboard colors cover surfaces, respect explicit text and restore theme tokens`, async ({ page }, testInfo) => {
    await openApp(page, "flyout", { theme });
    await expect(page.getByRole("listbox")).toBeVisible();
    const before = await themeTokens(page);
    await changeColors(page, { background: "#102030" });
    const panel = page.locator('[class*="panel_"]').first();
    await expect(panel).toHaveCSS("background-color", "rgb(16, 32, 48)");
    await expect(panel).toHaveCSS("color", "rgb(255, 255, 255)");
    await expect(page.getByRole("option").first()).toHaveCSS("background-color", "rgb(16, 32, 48)");
    expect((await themeTokens(page))["--input-bg"]).toBe("#102030");

    await changeColors(page, { background: "#102030", text: "#abcdef", accent: "#fedcba" });
    await expect(panel).toHaveCSS("color", "rgb(171, 205, 239)");
    await expect(page.getByRole("tab").first()).toHaveCSS("color", "rgb(254, 220, 186)");
    expect((await themeTokens(page))["--danger-text"]).toBe("#FF9B96");
    await page.getByRole("option").first().click({ button: "right" });
    await expect(page.getByRole("menu")).toHaveCSS("background-color", "rgb(16, 32, 48)");
    await expect(page.getByRole("menuitem", { name: /Delete/ })).toHaveCSS("color", "rgb(255, 155, 150)");
    await page.keyboard.press("Escape");

    await changeColors(page, {});
    await expect.poll(() => themeTokens(page)).toEqual(before);
    expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--panel-bg"))).toBe("");
    await testInfo.attach("restored-theme-tokens.json", { body: JSON.stringify({ theme, before, restored: await themeTokens(page) }, null, 2), contentType: "application/json" });
  });
}

test("settings commits only valid applied colors, preserves other choices and supports per-color/default reset", async ({ page }) => {
  await openApp(page, "settings", { settings: {
    clipboardColors: { background: "#102030", text: "#ABCDEF", accent: "#FEDCBA" },
    defaultNoteOpacity: 37, defaultNoteColor: "pink",
  } });
  await clipboardColorSettings(page);
  const colors = page.getByRole("group", { name: "Clipboard colors", exact: true });
  const background = colors.getByRole("group", { name: "Background color", exact: true });
  await background.getByRole("textbox", { name: "Background color", exact: true }).fill("#123");
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "settings_update"))).toEqual([]);
  await background.getByRole("button", { name: "Apply", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.settings.clipboardColors)).toEqual({ background: "#112233", text: "#ABCDEF", accent: "#FEDCBA" });
  await background.getByRole("textbox", { name: "Background color", exact: true }).fill("#badhex");
  await expect(background.getByRole("textbox", { name: "Background color", exact: true })).toHaveAttribute("aria-invalid", "true");
  await expect(background.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "settings_update").length)).toBe(1);

  await colors.getByRole("group", { name: "Text color", exact: true }).getByRole("button", { name: "Default", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.settings.clipboardColors)).toEqual({ background: "#112233", accent: "#FEDCBA" });
  await colors.getByRole("button", { name: "Reset all colors", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.settings.clipboardColors)).toEqual({});
  expect(await page.evaluate(() => [(window as any).__mock.settings.defaultNoteOpacity, (window as any).__mock.settings.defaultNoteColor])).toEqual([37, "pink"]);
});

test("custom default note color saves separately and applies to all notes only on the explicit action", async ({ page }) => {
  await openApp(page, "settings", { settings: { defaultNoteColor: "yellow", clipboardColors: { background: "#010203" } } });
  await customNoteColor(page);
  const custom = page.getByRole("group", { name: "Custom color", exact: true });
  await custom.getByRole("textbox", { name: "Custom color", exact: true }).fill("2468ac");
  await custom.getByRole("textbox", { name: "Custom color", exact: true }).press("Enter");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.settings.defaultNoteColor)).toBe("#2468AC");
  expect(await page.evaluate(() => (window as any).__mock.note.color)).toBe("yellow");
  await applyToExisting(page, ["Color"]);
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.color)).toBe("#2468AC");
  expect(await page.evaluate(() => (window as any).__mock.settings.clipboardColors)).toEqual({ background: "#010203" });
});

test("a rejected color save keeps the draft and committed settings, then permits retry", async ({ page }) => {
  await openApp(page, "settings", { settings: { clipboardColors: { background: "#102030" } } });
  await clipboardColorSettings(page);
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    let fail = true;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => {
      if (cmd === "settings_update" && args.patch.clipboardColors && fail) {
        fail = false;
        return Promise.reject(new Error("injected_color_save_failure"));
      }
      return invoke(cmd, args);
    };
  });
  const group = page.getByRole("group", { name: "Background color", exact: true });
  await group.getByRole("textbox", { name: "Background color", exact: true }).fill("#657483");
  await group.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText("Error: injected_color_save_failure", { exact: true })).toBeVisible();
  await expect(group.getByRole("textbox", { name: "Background color", exact: true })).toHaveValue("#657483");
  expect(await page.evaluate(() => (window as any).__mock.settings.clipboardColors)).toEqual({ background: "#102030" });
  await group.getByRole("button", { name: "Apply", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.settings.clipboardColors)).toEqual({ background: "#657483" });
});

test("clipboard overrides do not change another window's theme or the note's paper opacity", async ({ page }) => {
  await openApp(page, "note-1", { theme: "paper", note: { bgOpacity: 37 }, settings: { clipboardColors: { background: "#010203", text: "#FFEEDD", accent: "#123456" } } });
  await expect(page.locator(".tiptap")).toBeVisible();
  expect(await page.evaluate(() => [document.documentElement.style.getPropertyValue("--panel-bg"), document.documentElement.style.getPropertyValue("--text"), (window as any).__mock.note.bgOpacity])).toEqual(["", "", 37]);
  expect((await themeTokens(page))["--panel-bg"]).toBe("#fbf7ee");
});
