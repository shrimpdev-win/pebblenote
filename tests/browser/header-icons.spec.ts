import { expect, test, type Locator, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { noteSettingsButton, openApp } from "./mock";

const calls = (page: Page, cmd: string) => page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd), cmd);
// The flyout's first control is its pin; a note's is the Settings button that opens its popup.
const pinButton = (page: Page, note = false) => note ? noteSettingsButton(page) : page.getByRole("button", { name: /^(Always on top|Turn off always on top)$/, exact: true });
const closeButton = (page: Page, note = false) => page.getByRole("button", { name: note ? "Hide (you can reopen it from the library)" : "Close", exact: true });

async function icon(button: Locator, kind: "top" | "close" | "settings") {
  await expect(button.locator(`[data-window-control-icon="${kind}"]`)).toHaveCount(1);
  return button.evaluate((button) => {
    const svg = button.querySelector("svg")!;
    const bounds = (element: Element) => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const glyph = bounds(svg);
    const style = getComputedStyle(svg);
    return { button: bounds(button), glyph, buttonColor: getComputedStyle(button).color, color: style.color, stroke: style.stroke,
      fill: style.fill, strokeWidth: style.strokeWidth, viewBox: svg.getAttribute("viewBox"), rawStroke: svg.getAttribute("stroke"),
      hidden: svg.getAttribute("aria-hidden"), focusable: svg.getAttribute("focusable"), text: (button as HTMLElement).innerText.trim(),
      hit: document.elementFromPoint(glyph.x + glyph.width / 2, glyph.y + glyph.height / 2)?.closest("button") === button };
  });
}

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
  test(`${theme}: pin or Settings and close share monochrome geometry and stay accessible in narrow windows`, async ({ page }, testInfo) => {
    const evidence = [];
    for (const label of ["flyout", "note-1"] as const) {
      const note = label === "note-1";
      await openApp(page, label, { theme });
      for (const fontSize of [13, 20]) {
        await page.evaluate((fontSize) => {
          const mock = (window as any).__mock;
          mock.settings.fontSize = fontSize;
          mock.emit("settings://changed", { ...mock.settings });
        }, fontSize);
        await expect.poll(() => page.evaluate(() => Number(document.documentElement.style.zoom || 1))).toBeCloseTo(fontSize / 13, 5);
        for (const viewport of note ? [{ width: 200, height: 160 }, { width: 360, height: 400 }] : [{ width: 320, height: 360 }, { width: 396, height: 616 }]) {
          await page.setViewportSize(viewport);
          const pin = pinButton(page, note), close = closeButton(page, note);
          const closeIcon = await icon(close, "close");
          // A narrow note keeps its Settings button as a bare icon; a wider one adds the word.
          // (The breakpoint moved from 230 to 240 when the bar gained the library button.)
          const compact = note && viewport.width / (fontSize / 13) <= 240;
          await pin.hover();
          const pinIcon = await icon(pin, note ? "settings" : "top");
          expect(pinIcon.text).toBe(note && !compact ? "Settings" : "");
          if (note) {
            expect(pinIcon.button.height).toBeCloseTo(24 * fontSize / 13, 1);
            if (compact) expect(pinIcon.button.width).toBeCloseTo(24 * fontSize / 13, 1);
            else expect(pinIcon.button.width).toBeGreaterThan(pinIcon.glyph.width + 24);
            // The two controls do not overlap, and Settings comes first.
            expect(pinIcon.button.right).toBeLessThanOrEqual(closeIcon.button.x + 0.1);
          }
          for (const measured of [pinIcon, closeIcon]) {
            expect(measured.viewBox).toBe("0 0 24 24");
            expect(measured.rawStroke).toBe("currentColor");
            expect(measured.stroke).toBe(measured.buttonColor);
            expect(measured.color).toBe(measured.buttonColor);
            expect(measured.fill).toBe("none");
            expect(measured.hidden).toBe("true");
            expect(measured.focusable).toBe("false");
            if (measured === closeIcon) expect(measured.text).toBe("");
            expect(measured.hit).toBe(true);
            expect(measured.glyph.x).toBeGreaterThanOrEqual(measured.button.x - 0.1);
            expect(measured.glyph.right).toBeLessThanOrEqual(measured.button.right + 0.1);
            expect(measured.glyph.y).toBeGreaterThanOrEqual(measured.button.y - 0.1);
            expect(measured.glyph.bottom).toBeLessThanOrEqual(measured.button.bottom + 0.1);
            expect(measured.button.x).toBeGreaterThanOrEqual(0);
            expect(measured.button.right).toBeLessThanOrEqual(viewport.width);
            expect(measured.button.bottom).toBeLessThanOrEqual(viewport.height);
          }
          expect(pinIcon.glyph.width).toBeCloseTo(closeIcon.glyph.width, 2);
          expect(pinIcon.glyph.height).toBeCloseTo(closeIcon.glyph.height, 2);
          expect(pinIcon.strokeWidth).toBe(closeIcon.strokeWidth);
          expect(pinIcon.glyph.width).toBeCloseTo(16 * fontSize / 13, 1);
          expect(pinIcon.glyph.y + pinIcon.glyph.height / 2).toBeCloseTo(closeIcon.glyph.y + closeIcon.glyph.height / 2, 1);
          evidence.push({ theme, label, fontSize, viewport, pinIcon, closeIcon });
          if (theme === "fluent" && fontSize === 20 && viewport.width === (note ? 200 : 320)) {
            await page.screenshot({ path: testInfo.outputPath(`${label}-narrow-font20.png`), omitBackground: true });
          }
        }
      }
    }
    await writeFile(testInfo.outputPath("header-icon-geometry.json"), JSON.stringify(evidence, null, 2));
  });
}

test("flyout pin and close retain names, pressed state, keyboard activation and native command arguments", async ({ page }) => {
  await openApp(page, "flyout");
  const pin = pinButton(page);
  await expect(pin).toHaveAttribute("aria-pressed", "false");
  await expect(pin).toBeEnabled();
  await expect(pin).toHaveAttribute("title", "Always on top");
  await pin.click();
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await expect(pin).toHaveAccessibleName("Turn off always on top");
  await expect(pin).toHaveAttribute("title", "Turn off always on top");
  const active = await icon(pin, "top");
  expect(active.stroke).toBe(active.buttonColor);
  await pin.focus();
  await page.keyboard.press("Space");
  await expect(pin).toHaveAttribute("aria-pressed", "false");
  await expect(pin).toHaveAccessibleName("Always on top");
  expect((await calls(page, "flyout_set_pinned")).map((call: any) => call.args)).toEqual([{ pinned: true }, { pinned: false }]);
  expect(await calls(page, "flyout_hide")).toHaveLength(0);
  await closeButton(page).focus();
  await page.keyboard.press("Enter");
  expect(await calls(page, "flyout_hide")).toHaveLength(1);
  expect(await calls(page, "plugin:window|start_dragging")).toHaveLength(0);
});

test("the note's Settings button keeps its name and shows the popup's state while close still flushes and hides", async ({ page }) => {
  await openApp(page, "note-1");
  const settings = pinButton(page, true);
  const tip = "Settings for this note (colour, background, placement)";
  await expect(settings).toHaveAttribute("aria-haspopup", "dialog");
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  await expect(settings).toHaveAttribute("title", tip);
  await expect(settings).toHaveText("Settings");
  await settings.click();
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  // The name does not change with the state; the state is said by aria-expanded.
  await expect(settings).toHaveAccessibleName(tip);
  await expect(settings).toHaveAttribute("title", tip);
  await expect(settings).not.toHaveAttribute("aria-pressed");
  const active = await icon(settings, "settings");
  expect(active.stroke).toBe(active.buttonColor);
  await settings.focus();
  await page.keyboard.press("Space");
  await expect(settings).toHaveAttribute("aria-expanded", "false");
  expect((await calls(page, "note_panel_toggle")).map((call: any) => call.args)).toEqual([{ id: 1, open: true }, { id: 1, open: false }]);
  // Opening the popup changes nothing about the note itself.
  expect(await calls(page, "note_patch")).toHaveLength(0);
  expect(await calls(page, "note_hide")).toHaveLength(0);
  await closeButton(page, true).focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => calls(page, "note_hide").then((calls) => calls.length)).toBe(1);
  await expect.poll(() => calls(page, "note_flush_ack").then((calls) => calls.at(-1)?.args.success)).toBe(true);
});
