import { expect, test, type Locator, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { noteSettingsButton, openApp } from "./mock";

const title = (page: Page) => page.getByRole("textbox", { name: "Title", exact: true });
/** Any control of the bar other than the title: the Settings button. */
const pin = (page: Page) => noteSettingsButton(page);
const bar = (page: Page) => page.locator("[data-note-surface] > [data-tauri-drag-region]");
const setting = (page: Page) => page.getByRole("switch", { name: /Always show note titles/ });
const hash = "d".repeat(64);

async function effectiveOpacity(locator: Locator) {
  return locator.evaluate((element) => {
    let opacity = 1;
    for (let current: Element | null = element; current; current = current.parentElement) opacity *= Number(getComputedStyle(current).opacity);
    return opacity;
  });
}

async function inactive(page: Page) {
  await page.mouse.move(-10, -10);
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.dispatchEvent(new Event("blur"));
  });
  await expect(page.locator("[data-note-surface]")).toHaveClass(/inactive/);
  expect(await page.locator("[data-note-surface]").evaluate((surface) => surface.matches(":hover, :focus-within"))).toBe(false);
}

async function setAlways(page: Page, visible: boolean) {
  await page.evaluate(async (visible) => {
    await (window as any).__TAURI_INTERNALS__.invoke("settings_update", { patch: { noteTitleAlwaysVisible: visible } });
  }, visible);
}

async function geometry(page: Page) {
  return page.locator(".tiptap").evaluate((editor) => {
    const bounds = (element: Element) => { const r = element.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; };
    return { title: bounds(document.querySelector("[data-note-surface] input")!), body: bounds(editor.parentElement!), editor: bounds(editor) };
  });
}

async function titleAppearance(page: Page) {
  return title(page).evaluate((input) => {
    const style = getComputedStyle(input), bar = getComputedStyle(input.closest("[data-note-surface] > [data-tauri-drag-region]")!);
    const rgba = (raw: string) => (raw.match(/[\d.]+/g) ?? []).map(Number);
    const foreground = rgba(style.color), background = rgba(style.backgroundColor);
    const luminance = (rgb: number[]) => rgb.slice(0, 3).map((v) => v / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const light = luminance(foreground), dark = luminance(background);
    const rect = input.getBoundingClientRect();
    return { color: style.color, background: style.backgroundColor, alpha: background[3] ?? 1,
      contrast: (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05),
      barBackground: bar.backgroundColor, barBorder: bar.borderBottomColor,
      bounds: { x: rect.x, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width },
      hit: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === input };
  });
}

test("default hides inactive titles; live setting keeps only the title without moving content or reloading the note", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 400 });
  await openApp(page, "note-1", { note: { title: "Visible when requested" } });
  await inactive(page);
  expect(await page.evaluate(() => (window as any).__mock.settings.noteTitleAlwaysVisible)).toBe(false);
  await expect.poll(() => effectiveOpacity(title(page))).toBe(0);
  await expect.poll(() => effectiveOpacity(pin(page))).toBe(0);
  const before = await geometry(page);
  const reads = await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => ["note_get", "note_draft_get", "note_surface_ready"].includes(call.cmd)).length);
  await setAlways(page, true);
  await expect.poll(() => effectiveOpacity(title(page))).toBe(1);
  await expect.poll(() => effectiveOpacity(pin(page))).toBe(0);
  await expect(pin(page)).toHaveCSS("pointer-events", "none");
  expect(await geometry(page)).toEqual(before);
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => ["note_get", "note_draft_get", "note_surface_ready"].includes(call.cmd)).length)).toBe(reads);
  await page.screenshot({ path: testInfo.outputPath("inactive-title-only.png"), omitBackground: true });
  await setAlways(page, false);
  await expect.poll(() => effectiveOpacity(title(page))).toBe(0);
  await expect.poll(() => effectiveOpacity(pin(page))).toBe(0);
  expect(await geometry(page)).toEqual(before);
  await title(page).hover();
  await expect.poll(() => effectiveOpacity(pin(page))).toBe(1);
  await inactive(page);
  await title(page).focus();
  await expect.poll(() => effectiveOpacity(title(page))).toBe(1);
  await expect.poll(() => effectiveOpacity(pin(page))).toBe(1);
  await inactive(page);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => effectiveOpacity(pin(page))).toBe(1);
});

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
  test(`${theme}: always-visible titles remain readable and editable over paper, images and transparency`, async ({ page }, testInfo) => {
    await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="60" height="80" fill="#fff"/><rect x="60" width="60" height="80" fill="#111"/></svg>' }));
    await page.setViewportSize({ width: 360, height: 400 });
    await openApp(page, "note-1", { theme, settings: { noteTitleAlwaysVisible: true }, note: { title: "Always visible title" } });
    const observations = [];
    const variants = [
      { bgOpacity: 100, bgTransparent: false, background: null, color: "yellow" },
      { bgOpacity: 0, bgTransparent: false, background: null, color: "yellow" },
      { bgOpacity: 100, bgTransparent: false, background: hash, color: "yellow" },
      { bgOpacity: 0, bgTransparent: false, background: hash, color: "yellow" },
      { bgOpacity: 0, bgTransparent: true, background: hash, color: "#152438" },
    ];
    for (const fontSize of [13, 20]) {
      await page.evaluate(async (fontSize) => { await (window as any).__TAURI_INTERNALS__.invoke("settings_update", { patch: { fontSize } }); }, fontSize);
      for (const [index, patch] of variants.entries()) {
        await page.evaluate(async (patch) => { await (window as any).__TAURI_INTERNALS__.invoke("note_patch", { id: 1, patch }); }, patch);
        await expect.poll(() => page.evaluate(() => (window as any).__mock.note.bgOpacity)).toBe(patch.bgOpacity);
        const image = page.locator('[class*="bgImage_"]');
        if (patch.background && !patch.bgTransparent) await expect(image).toHaveCSS("background-image", new RegExp(hash));
        else await expect(image).toHaveCount(0);
        await inactive(page);
        await expect.poll(() => effectiveOpacity(title(page))).toBe(1);
        await expect.poll(() => effectiveOpacity(pin(page))).toBe(0);
        // The existing bar transition lasts 150ms. Sample the final state,
        // without disabling animation or accepting a partially opaque strip.
        await expect(bar(page)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        const appearance = await titleAppearance(page);
        expect(appearance.alpha).toBe(1);
        expect(appearance.contrast).toBeGreaterThanOrEqual(4.5);
        expect(appearance.barBackground).toBe("rgba(0, 0, 0, 0)");
        expect(appearance.barBorder).toBe("rgba(0, 0, 0, 0)");
        expect(appearance.bounds.width).toBeGreaterThan(20);
        expect(appearance.bounds.x).toBeGreaterThanOrEqual(0);
        expect(appearance.bounds.right).toBeLessThanOrEqual(360);
        expect(appearance.hit).toBe(true);
        observations.push({ theme, fontSize, patch, ...appearance });
        const text = `Edited ${theme} ${fontSize} ${index}`;
        await title(page).fill(text);
        await expect.poll(() => effectiveOpacity(pin(page))).toBe(1);
        await inactive(page);
        await expect.poll(() => (page.evaluate(() => (window as any).__mock.note.title))).toBe(text);
        await expect.poll(() => effectiveOpacity(pin(page))).toBe(0);
        await expect.poll(() => effectiveOpacity(title(page))).toBe(1);
        if (fontSize === 20 && index === 3) await page.screenshot({ path: testInfo.outputPath(`${theme}-image-title-font20.png`), omitBackground: true });
      }
    }
    await page.screenshot({ path: testInfo.outputPath(`${theme}-transparent-title-font20.png`), omitBackground: true });
    await writeFile(testInfo.outputPath("title-appearance.json"), JSON.stringify(observations, null, 2));
  });
}

test("new empty note and reopened saved note read the persisted title preference", async ({ page }) => {
  await openApp(page, "note-1", { settings: { noteTitleAlwaysVisible: true } });
  await inactive(page);
  await expect(title(page)).toHaveValue("");
  await expect.poll(() => effectiveOpacity(title(page))).toBe(1);
  await expect.poll(() => effectiveOpacity(pin(page))).toBe(0);
  await openApp(page, "note-1", { settings: { noteTitleAlwaysVisible: true }, note: { title: "Saved title" } });
  await inactive(page);
  await expect(title(page)).toHaveValue("Saved title");
  await expect.poll(() => effectiveOpacity(title(page))).toBe(1);
  await page.reload();
  await expect(title(page)).toHaveValue("Saved title");
  await inactive(page);
  await expect.poll(() => effectiveOpacity(title(page))).toBe(1);
  await expect.poll(() => effectiveOpacity(pin(page))).toBe(0);
});

test("newer live title preference wins over a delayed initial settings read", async ({ page }) => {
  await openApp(page, "note-1", { holdSettingsReads: true, note: { title: "Latest preference" } });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSettingsReads.length)).toBeGreaterThan(0);
  await inactive(page);
  await setAlways(page, true);
  await expect.poll(() => effectiveOpacity(title(page))).toBe(1);
  await page.evaluate(() => (window as any).__mock.releaseSettingsReads());
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSettingsReads.length)).toBe(0);
  await expect.poll(() => page.evaluate(() => (window as any).__mock.appliedSurfaces.length)).toBeGreaterThan(0);
  await expect.poll(() => effectiveOpacity(title(page))).toBe(1);
  await expect.poll(() => effectiveOpacity(pin(page))).toBe(0);
});

test("Notes setting is off by default and keyboard toggles persist exact global patches", async ({ page }) => {
  await openApp(page, "settings");
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  const toggle = setting(page);
  await expect(toggle).not.toBeChecked();
  await toggle.focus();
  await toggle.press("Space");
  await expect(toggle).toBeChecked();
  expect(await page.evaluate(() => (window as any).__mock.settings.noteTitleAlwaysVisible)).toBe(true);
  await toggle.press("Space");
  await expect(toggle).not.toBeChecked();
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "settings_update").map((call: any) => call.args.patch))).toEqual([{ noteTitleAlwaysVisible: true }, { noteTitleAlwaysVisible: false }]);
  expect(await page.evaluate(() => (window as any).__mock.calls.some((call: any) => call.cmd === "note_patch"))).toBe(false);
});

test("failed title preference save preserves the previous value, exposes error and allows retry", async ({ page }) => {
  await openApp(page, "settings");
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await page.evaluate(() => {
    const target = window as any, original = target.__TAURI_INTERNALS__.invoke;
    target.__rejectTitleSetting = null;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => {
      if (cmd === "settings_update" && args.patch.noteTitleAlwaysVisible === true && !target.__titleFailureDelivered) {
        target.__mock.calls.push({ cmd, args });
        return new Promise((_resolve, reject) => { target.__rejectTitleSetting = () => { target.__titleFailureDelivered = true; reject(new Error("injected_title_setting_error")); }; });
      }
      return original(cmd, args);
    };
  });
  const toggle = setting(page);
  await toggle.click();
  await expect(toggle).toBeDisabled();
  await expect(toggle).not.toBeChecked();
  expect(await page.evaluate(() => (window as any).__mock.settings.noteTitleAlwaysVisible)).toBe(false);
  await page.evaluate(() => (window as any).__rejectTitleSetting());
  await expect(page.getByRole("status")).toContainText("injected_title_setting_error");
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(await page.evaluate(() => (window as any).__mock.settings.noteTitleAlwaysVisible)).toBe(true);
});
