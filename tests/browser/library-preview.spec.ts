import { expect, test, type Locator } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp } from "./mock";

async function previewGeometry(card: Locator) {
  return card.evaluate((element) => {
    const preview = element.querySelector("p")!;
    const text = preview.firstChild!;
    const bounds = preview.getBoundingClientRect();
    const cardBounds = element.getBoundingClientRect();
    const footerElement = element.querySelector("footer")!;
    const footer = footerElement.getBoundingClientRect();
    const visibleLines = [];
    let offset = 0;
    for (const line of text.textContent!.split("\n")) {
      const range = document.createRange();
      range.setStart(text, offset);
      range.setEnd(text, offset + line.length);
      for (const rect of range.getClientRects()) {
        if (rect.width && rect.bottom > bounds.top + 0.5 && rect.top < bounds.bottom - 0.5) {
          visibleLines.push({ top: rect.top, bottom: rect.bottom });
        }
      }
      offset += line.length + 1;
    }
    return {
      preview: { top: bounds.top, bottom: bounds.bottom }, visibleLines,
      card: { top: cardBounds.top, bottom: cardBounds.bottom, height: cardBounds.height },
      footer: { contentTop: Math.min(...Array.from(footerElement.children).filter((child) => getComputedStyle(child).position !== "absolute").map((child) => child.getBoundingClientRect().top)), bottom: footer.bottom },
      zoom: Number(getComputedStyle(document.documentElement).zoom),
    };
  });
}

test("library previews keep whole lines and footer controls with images, zoom and rename", async ({ context }, testInfo) => {
  const observations = [];
  // Default, the Store screenshot's fractional zoom, and the largest text setting.
  // Paper/Neon exercise the two alternative note font families at that largest size.
  const cases = [
    { theme: "fluent", fontSize: 13, width: 1366 },
    { theme: "fluent", fontSize: 15, width: 1366 },
    { theme: "fluent", fontSize: 20, width: 630 },
    { theme: "paper", fontSize: 20, width: 630 },
    { theme: "neon", fontSize: 20, width: 630 },
  ];
  for (const entry of cases) {
    const page = await context.newPage();
    await page.setViewportSize({ width: entry.width, height: 820 });
    await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="300"><rect width="960" height="300" fill="#cce5df"/></svg>',
    }));
    await openApp(page, "library", {
      ...entry,
      note: { images: ["a".repeat(64)], imageCount: 1, contentText: Array.from({ length: 12 }, (_, i) => `Preview line ${i + 1}`).join("\n") },
    });
    const card = page.getByRole("article");
    await expect(card).toHaveCount(1);
    await expect(card.locator("img")).toHaveJSProperty("complete", true);

    const check = async (expectedLines: number, state: string) => {
      const layout = await previewGeometry(card);
      observations.push({ ...entry, state, layout });
      expect(layout.visibleLines, `${entry.theme}/${entry.fontSize}/${state}`).toHaveLength(expectedLines);
      for (const line of layout.visibleLines) {
        expect(line.top).toBeGreaterThanOrEqual(layout.preview.top - 0.5);
        expect(line.bottom).toBeLessThanOrEqual(layout.preview.bottom + 0.5);
      }
      expect(layout.card.height / layout.zoom).toBeCloseTo(180, 0);
      expect(layout.preview.bottom).toBeLessThanOrEqual(layout.footer.contentTop - 5 * layout.zoom);
      expect(layout.card.bottom - layout.footer.bottom).toBeCloseTo(10 * layout.zoom, 0);
      await expect(card.locator("footer")).toContainText("Open");
    };
    await check(2, "image");
    await card.focus();
    // The hover actions never cover the date and the state badge (PRD-0.2 D-15).
    const footerTop = await card.locator("footer > span").first().evaluate((element) => element.getBoundingClientRect().top);
    const actionsBottom = await card.locator("footer > fieldset").evaluate((element) => element.getBoundingClientRect().bottom);
    expect(actionsBottom).toBeLessThanOrEqual(footerTop + 0.5);
    for (const name of ["Hide", "Rename", "Move to trash"]) {
      const button = card.getByRole("button", { name, exact: true });
      await expect(button).toBeVisible();
      const box = await button.boundingBox();
      const cardBox = await card.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(cardBox!.x);
      expect(box!.x + box!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 0.5);
      expect(box!.y + box!.height).toBeLessThanOrEqual(cardBox!.y + cardBox!.height + 0.5);
    }
    await card.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(card.getByRole("textbox", { name: "Rename" })).toBeFocused();
    await check(2, "renaming-image");
    await card.getByRole("textbox", { name: "Rename" }).press("Escape");
    await page.getByRole("textbox", { name: /^Search notes/ }).focus();
    await page.mouse.move(0, 0);
    await page.screenshot({ path: testInfo.outputPath(`${entry.theme}-${entry.fontSize}-image.png`) });

    await page.evaluate(() => {
      const mock = (window as any).__mock;
      mock.note.images = [];
      mock.note.imageCount = 0;
      mock.emit("note://changed", { id: 1 });
    });
    await expect(card.locator("img")).toHaveCount(0);
    await check(5, "text-only");
    await page.close();
  }
  await writeFile(testInfo.outputPath("preview-layout.json"), JSON.stringify(observations, null, 2));
});
