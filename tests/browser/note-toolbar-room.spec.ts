import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

const LINES = 40;
const lines = JSON.stringify({ type: "doc", content: Array.from({ length: LINES }, (_, i) => ({ type: "paragraph", content: [{ type: "text", text: `line ${i + 1}` }] })) });
const button = (page: Page) => page.getByRole("button", { name: "Text color / Highlight", exact: true });

/** Bottom edges and the first line's position, in whole pixels. */
const layout = (page: Page) => page.evaluate(() => {
  const editor = document.querySelector(".tiptap")!;
  const shelf = document.querySelector("[data-note-items]");
  return {
    textBottom: Math.round(editor.parentElement!.getBoundingClientRect().bottom),
    firstLine: Math.round(editor.firstElementChild!.getBoundingClientRect().top),
    shelfTop: shelf ? Math.round(shelf.getBoundingClientRect().top) : window.innerHeight,
  };
});

for (const items of [[], [{ label: "Editor", path: "C:\\Tools\\Editor.lnk" }]]) test(`the text uses the toolbar's room while the toolbar is away (${items.length} shelf items)`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 260, height: 320 });
  await openApp(page, "note-1", { note: { title: "Long", doc: lines, contentText: "line" }, items });
  await expect(page.locator("[data-note-items]")).toHaveCount(items.length);
  await page.mouse.move(-10, -10);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(button(page)).toHaveCSS("pointer-events", "none");
  const away = await layout(page);
  expect(away.textBottom).toBe(away.shelfTop);
  await page.screenshot({ path: testInfo.outputPath("away.png") });

  await page.mouse.move(120, 120);
  await expect(button(page)).toHaveCSS("pointer-events", "auto");
  const over = await layout(page);
  expect(over.textBottom).toBeLessThan(away.textBottom - 20);
  // Nothing the reader is looking at moves.
  expect([over.firstLine, over.shelfTop]).toEqual([away.firstLine, away.shelfTop]);
  const box = (await button(page).boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(over.textBottom - 1);
  expect(box.y + box.height).toBeLessThanOrEqual(over.shelfTop + 1);
  await page.waitForTimeout(200);
  await page.screenshot({ path: testInfo.outputPath("over.png") });

  // The last line can still be brought above the toolbar.
  await page.mouse.wheel(0, 5000);
  await expect.poll(async () => {
    const last = (await page.locator(".tiptap").getByText(`line ${LINES}`, { exact: true }).boundingBox())!;
    return last.y + last.height <= over.textBottom + 1;
  }).toBe(true);
});
