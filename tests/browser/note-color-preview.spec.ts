import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp, patchNote } from "./mock";

const colors = [["Yellow", "yellow"], ["Blue", "blue"], ["Pink", "pink"], ["Green", "green"], ["Purple", "purple"], ["Gray", "gray"]] as const;
const rgb = (hex: string) => [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
const cssRgb = (hex: string) => `rgb(${rgb(hex).join(", ")})`;
const customHex = (page: Page) => page.getByRole("group", { name: "Custom color", exact: true }).getByRole("textbox", { name: "Custom color", exact: true });
const nativeColor = (page: Page) => page.evaluate(() => (window as any).__mock.appliedSurfaces.at(-1)?.color);

async function changeTheme(page: Page, theme: string) {
  // The same event is sent by the actual Settings window to other mounted windows.
  await page.evaluate((theme) => {
    const mock = (window as any).__mock;
    mock.settings.theme = theme;
    mock.emit("settings://changed", { ...mock.settings });
  }, theme);
}

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
  test(`${theme}: six default-color and popup swatches match paper, HEX, native surface and library`, async ({ page }, testInfo) => {
    const measurements: { id: string; hex: string; settingsSwatch: string; paper?: string; menuSwatch?: string; library?: string }[] = [];
    await openApp(page, "settings", { theme, settings: { defaultNoteColor: "yellow" } });
    await page.getByRole("button", { name: "Notes", exact: true }).click();
    await page.getByText("Choose another color…", { exact: true }).click();
    const defaults = page.getByRole("group", { name: "Default note color", exact: true });
    for (const [name, id] of colors) {
      const swatch = defaults.getByRole("button", { name, exact: true });
      await swatch.click();
      await expect(swatch).toHaveAttribute("aria-pressed", "true");
      await expect(swatch).toBeEnabled();
      const hex = await customHex(page).inputValue();
      const settingsSwatch = await swatch.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteColor)).toBe(id);
      // Selecting a default must not recolor an existing note as a side effect.
      expect(await page.evaluate(() => (window as any).__mock.note.color)).toBe("yellow");
      measurements.push({ id, hex, settingsSwatch });
      if (theme === "neon" && id === "yellow") await page.screenshot({ path: testInfo.outputPath("neon-default-color.png") });
    }

    // The note's own swatches are in its settings popup (a window of its own) ...
    await openApp(page, "notepanel-1", { theme, note: { color: "yellow" } });
    await page.getByRole("button", { name: "Pick another colour", exact: true }).click();
    for (const [index, [name, id]] of colors.entries()) {
      const swatch = page.getByRole("button", { name, exact: true });
      await swatch.click();
      await expect(swatch).toHaveAttribute("aria-pressed", "true");
      await expect(swatch).toBeEnabled();
      const measurement = measurements[index];
      measurement.menuSwatch = await swatch.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(measurement.menuSwatch, `${theme}/${id} popup preview`).toBe(measurement.settingsSwatch);
      await expect(customHex(page)).toHaveValue(measurement.hex);
      expect(await page.evaluate(() => (window as any).__mock.note.color)).toBe(id);
      if (theme === "neon" && id === "yellow") await page.screenshot({ path: testInfo.outputPath("neon-popup-color.png") });
    }

    // ... and the note window paints exactly what they showed.
    await openApp(page, "note-1", { theme, note: { color: "yellow" } });
    for (const [index, [, id]] of colors.entries()) {
      await patchNote(page, { color: id });
      const measurement = measurements[index];
      await expect(page.locator("[data-note-surface]")).toHaveCSS("background-color", measurement.menuSwatch!);
      const paper = await page.locator("[data-note-surface]").evaluate((el) => getComputedStyle(el).backgroundColor);
      measurement.paper = paper;
      expect(measurement.settingsSwatch, `${theme}/${id} Settings preview`).toBe(paper);
      expect(paper).toBe(cssRgb(measurement.hex));
      await expect.poll(() => nativeColor(page)).toEqual(rgb(measurement.hex));
      if (theme === "neon" && id === "yellow") await page.screenshot({ path: testInfo.outputPath("neon-note-color.png") });
    }

    await openApp(page, "library", { theme, note: { color: "yellow" } });
    for (const measurement of measurements) {
      await page.evaluate((color) => {
        const mock = (window as any).__mock;
        mock.note.color = color;
        mock.emit("note://changed", { id: 1 });
      }, measurement.id);
      await expect(page.getByRole("article")).toHaveCSS("background-color", measurement.paper!);
      measurement.library = await page.getByRole("article").evaluate((el) => getComputedStyle(el).backgroundColor);
    }
    await writeFile(testInfo.outputPath("color-preview-comparison.json"), JSON.stringify(measurements, null, 2));
  });
}

test("live theme changes keep preset previews synchronized while explicit custom colors remain exact", async ({ page }, testInfo) => {
  const appearances = [{ theme: "fluent", hex: "#E3EFFF" }, { theme: "neon", hex: "#111A24" }, { theme: "paper", hex: "#C3E3FF" }];
  const measurements = [];
  await openApp(page, "settings", { settings: { defaultNoteColor: "blue" } });
  await page.getByRole("button", { name: "Notes", exact: true }).click();
    await page.getByText("Choose another color…", { exact: true }).click();
  for (const { theme, hex } of appearances) {
    await changeTheme(page, theme);
    const swatch = page.getByRole("group", { name: "Default note color", exact: true }).getByRole("button", { name: "Blue", exact: true });
    await expect(swatch).toHaveCSS("background-color", cssRgb(hex));
    await expect(customHex(page)).toHaveValue(hex);
    expect(await page.evaluate(() => (window as any).__mock.settings.defaultNoteColor)).toBe("blue");
    measurements.push({ window: "settings", theme, hex });
  }
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "settings_update"))).toHaveLength(0);

  await openApp(page, "notepanel-1", { note: { color: "blue" } });
  await page.getByRole("button", { name: "Pick another colour", exact: true }).click();
  for (const { theme, hex } of appearances) {
    await changeTheme(page, theme);
    await expect(page.getByRole("button", { name: "Blue", exact: true })).toHaveCSS("background-color", cssRgb(hex));
    await expect(customHex(page)).toHaveValue(hex);
    expect(await page.evaluate(() => (window as any).__mock.note.color)).toBe("blue");
    measurements.push({ window: "popup", theme, hex });
  }
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_patch"))).toHaveLength(0);
  await customHex(page).fill("#2468ac");
  await page.getByRole("group", { name: "Custom color", exact: true }).getByRole("button", { name: "Apply", exact: true }).click();
  const own = page.getByRole("button", { name: "Pick another colour", exact: true });
  for (const theme of ["fluent", "neon", "aurora"]) {
    await changeTheme(page, theme);
    await expect(customHex(page)).toHaveValue("#2468AC");
    await expect(own).toHaveCSS("background-color", "rgb(36, 104, 172)");
    await expect(own).toHaveAttribute("aria-pressed", "true");
    expect(await page.evaluate(() => (window as any).__mock.note.color)).toBe("#2468AC");
  }

  await openApp(page, "note-1", { note: { color: "blue" } });
  for (const { theme, hex } of appearances) {
    await changeTheme(page, theme);
    await expect(page.locator("[data-note-surface]")).toHaveCSS("background-color", cssRgb(hex));
    await expect.poll(() => nativeColor(page)).toEqual(rgb(hex));
    expect(await page.evaluate(() => (window as any).__mock.note.color)).toBe("blue");
    measurements.push({ window: "note", theme, hex });
  }
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_patch"))).toHaveLength(0);
  await patchNote(page, { color: "#2468AC" });
  for (const theme of ["fluent", "neon", "aurora"]) {
    await changeTheme(page, theme);
    await expect(page.locator("[data-note-surface]")).toHaveCSS("background-color", "rgb(36, 104, 172)");
    await expect.poll(() => nativeColor(page)).toEqual([36, 104, 172]);
    expect(await page.evaluate(() => (window as any).__mock.note.color)).toBe("#2468AC");
  }
  await writeFile(testInfo.outputPath("live-theme-preview.json"), JSON.stringify(measurements, null, 2));
});
