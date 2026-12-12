import { expect, test, type Page } from "@playwright/test";
import { openApp, openPanelMore, patchNote } from "./mock";

const own = "a".repeat(64);
const other = "b".repeat(64);
const saved = (page: Page) => page.evaluate(() => {
  const note = (window as any).__mock.note;
  return { locked: Boolean(note.bgLocked), hash: note.bgHash, choices: note.bgChoices, color: note.color, transparent: Boolean(note.bgTransparent) };
});
const invoke = (page: Page, cmd: string, args: Record<string, unknown> = {}) =>
  page.evaluate(([c, a]) => (window as any).__TAURI_INTERNALS__.invoke(c, a), [cmd, args] as const);

test("a locked note is skipped by bulk appearance changes and can still be changed itself", async ({ page }) => {
  // The lock lives in the note's settings popup, under "More".
  await openApp(page, "notepanel-1", { note: { color: "blue", bgHash: own, bgChoices: [own], bgTint: 20 } });
  await openPanelMore(page);
  const lock = page.getByRole("switch", { name: "Lock this look", exact: true });
  await expect(lock).not.toBeChecked();
  await expect(lock).toHaveAccessibleDescription(/leaves this note unchanged/);
  await lock.check();
  await expect(lock).toBeChecked();
  await expect(lock).toBeEnabled();
  expect((await saved(page)).locked).toBe(true);
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "note_patch").map((call: any) => call.args)))
    .toEqual([{ id: 1, patch: { bgLocked: true } }]);

  expect(await invoke(page, "notes_count_active")).toBe(0);
  expect(await invoke(page, "notes_apply_background_all", { background: { hash: other, tint: 82, blur: false, pos: 50 }, choices: [other] })).toBe(0);
  expect(await invoke(page, "notes_apply_color_all", { color: "pink" })).toBe(0);
  expect(await invoke(page, "notes_apply_transparency_all", { transparent: true })).toBe(0);
  expect(await saved(page)).toEqual({ locked: true, hash: own, choices: [own], color: "blue", transparent: false });
  await expect(lock).toBeChecked();
  await expect(page.getByRole("button", { name: "Blue", exact: true })).toHaveAttribute("aria-pressed", "true");

  // The lock only excludes bulk changes; this note's own controls still work.
  const textOnly = page.getByRole("switch", { name: "Show text only", exact: true });
  await textOnly.check();
  await expect(textOnly).toBeChecked();
  expect((await saved(page)).transparent).toBe(true);
  await page.getByRole("button", { name: "Green", exact: true }).click();
  await expect(page.getByRole("button", { name: "Green", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect((await saved(page)).color).toBe("green");

  await lock.uncheck();
  await expect(lock).not.toBeChecked();
  expect(await invoke(page, "notes_count_active")).toBe(1);
  expect(await invoke(page, "notes_apply_color_all", { color: "pink" })).toBe(1);
  expect((await saved(page)).color).toBe("pink");
  // The popup follows a bulk change made elsewhere.
  await expect(page.getByRole("button", { name: "Pink", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("a locked note window keeps its look when a bulk change is announced", async ({ page }) => {
  await openApp(page, "note-1", { note: { color: "blue", bgLocked: true } });
  const surface = page.locator("[data-note-surface]");
  await expect(surface).toHaveCSS("background-color", "rgb(227, 239, 255)");
  expect(await invoke(page, "notes_apply_color_all", { color: "pink" })).toBe(0);
  expect(await invoke(page, "notes_apply_transparency_all", { transparent: true })).toBe(0);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(surface).toHaveCSS("background-color", "rgb(227, 239, 255)");
  // Unlocked from the popup, the next bulk change reaches it.
  await patchNote(page, { bgLocked: false });
  expect(await invoke(page, "notes_apply_color_all", { color: "pink" })).toBe(1);
  await expect(surface).toHaveCSS("background-color", "rgb(255, 228, 240)");
});
