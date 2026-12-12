import { expect, test, type Page } from "@playwright/test";
import { noteSettingsButton, openApp } from "./mock";

const calls = (page: Page, cmd: string) =>
  page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd).map((call: any) => call.args), cmd);

test("the note bar explains snapping, and size matching names its note without touching content", async ({ page }) => {
  await openApp(page, "note-1", { note: { title: "Keep my text" } });
  await expect(page.locator("[data-tauri-drag-region]").first()).toHaveAttribute("title", /Hold Alt/);
  // "Match size" lives in the note's settings popup, which is a window of its own.
  await openApp(page, "notepanel-1", { note: { title: "Keep my text" } });
  await page.getByRole("button", { name: "Match size", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("Matched the size of the touching note.");
  // The popup is not the note window, so it says which note to resize.
  expect(await calls(page, "note_match_neighbor_size")).toEqual([{ id: 1 }]);
  expect(await page.evaluate(() => (window as any).__mock.note.title)).toBe("Keep my text");
  await expect(page.getByRole("alert")).toHaveCount(0);
  // The popup stays open for the next change.
  expect(await calls(page, "note_panel_close")).toEqual([]);
});

for (const [result, message] of [
  ["noNeighbor", "Move this note against another note's edge first."],
  ["noRoom", "There isn't enough room"],
  ["fail", "injected_match_size_error"],
]) {
  test(`size matching explains ${result} and leaves the popup usable`, async ({ page }) => {
    await openApp(page, "notepanel-1");
    await page.evaluate((value) => { (window as any).__mock.matchSize = value; }, result);
    const match = page.getByRole("button", { name: "Match size", exact: true });
    await match.click();
    await expect(page.getByRole("alert")).toContainText(message);
    await expect(match).toBeEnabled();
    await expect(page.locator("[data-note-panel]")).toHaveAttribute("aria-busy", "false");
    // Trying again after moving the notes works without reopening the popup.
    await page.evaluate(() => { (window as any).__mock.matchSize = "matched"; });
    await match.click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("status")).toHaveText("Matched the size of the touching note.");
  });
}

test("the Korean size action is reached from a minimum size note through its Settings button", async ({ page }) => {
  await page.setViewportSize({ width: 200, height: 160 });
  await openApp(page, "note-1", { settings: { language: "ko", resolvedLanguage: "ko" } });
  const settings = page.getByRole("button", { name: "이 메모 설정 (색·배경·놓는 곳)", exact: true });
  await expect(settings).toBeInViewport({ ratio: 1 });
  await settings.click();
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  expect(await calls(page, "note_panel_toggle")).toEqual([{ id: 1, open: true }]);
  // The English name is gone with the language.
  await expect(noteSettingsButton(page)).toHaveCount(0);

  // The popup opens beside the note at its own size, whatever the note's size.
  await page.setViewportSize({ width: 332, height: 600 });
  await openApp(page, "notepanel-1", { settings: { language: "ko", resolvedLanguage: "ko" } });
  const action = page.getByRole("button", { name: "크기 맞추기", exact: true });
  await action.scrollIntoViewIfNeeded();
  await expect(action).toBeInViewport({ ratio: 1 });
  await action.click();
  await expect(page.getByRole("status")).toHaveText("붙은 메모와 크기를 맞췄습니다.");
  expect(await calls(page, "note_match_neighbor_size")).toEqual([{ id: 1 }]);
});
