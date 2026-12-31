import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp } from "./mock";

const wideHash = "a".repeat(64);
const tallHash = "b".repeat(64);
const imageClips = Array.from({ length: 20 }, (_, index) => ({
  id: 101 + index, kind: index === 5 ? "files" : "image",
  preview: index === 5 ? "C:\\Stored Images\\portrait.png" : `${index % 2 ? "Tall" : "Wide"} image ${index + 1}`,
  blobHash: index % 2 ? tallHash : wideHash,
  width: index % 2 ? 120 : 1200, height: index % 2 ? 1200 : 120,
  byteSize: 5_242_880, sourceExe: `${"VeryLongImageApplicationName".repeat(8)}.exe`,
}));

async function routeImages(page: Page) {
  await page.route("http://mmblob.localhost/**", (route) => {
    const tall = route.request().url().endsWith(tallHash);
    const width = tall ? 120 : 1200;
    const height = tall ? 1200 : 120;
    const end = tall
      ? '<rect width="120" height="120" fill="#ed1c24"/><rect y="1080" width="120" height="120" fill="#255cff"/>'
      : '<rect width="120" height="120" fill="#ed1c24"/><rect x="1080" width="120" height="120" fill="#255cff"/>';
    return route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="#36bd74"/>${end}</svg>`,
    });
  });
}

async function galleryLayout(page: Page) {
  return page.getByRole("listbox").evaluate((list) => {
    const bounds = (element: Element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right };
    };
    return {
      list: bounds(list), clientWidth: list.clientWidth, scrollWidth: list.scrollWidth,
      clientHeight: list.clientHeight, scrollHeight: list.scrollHeight,
      scrollLeft: list.scrollLeft, scrollTop: list.scrollTop,
      documentWidth: document.documentElement.clientWidth, documentScrollWidth: document.documentElement.scrollWidth,
      cards: [...list.querySelectorAll('[role="option"]')].map((card) => {
        const image = card.querySelector("img")!;
        return { id: card.id, ...bounds(card), image: {
          ...bounds(image), fit: getComputedStyle(image).objectFit, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight,
        } };
      }),
    };
  });
}

function expectContained(layout: Awaited<ReturnType<typeof galleryLayout>>) {
  expect.soft(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth);
  expect.soft(layout.scrollLeft).toBe(0);
  expect.soft(layout.documentScrollWidth).toBeLessThanOrEqual(layout.documentWidth);
  for (const card of layout.cards) {
    expect.soft(card.x, card.id).toBeGreaterThanOrEqual(layout.list.x);
    expect.soft(card.right, card.id).toBeLessThanOrEqual(layout.list.x + layout.clientWidth);
    expect.soft(card.image.fit, card.id).toBe("contain");
  }
}

for (const width of [380, 420]) {
  test(`${width}px image gallery keeps two columns inside the list and shows both ends of wide and tall thumbnails`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 600 });
    await routeImages(page);
    await openApp(page, "flyout", { clips: imageClips.slice(0, 6) });
    await page.getByRole("tab", { name: "Images", exact: true }).click();
    await expect(page.getByRole("option")).toHaveCount(6);
    await expect.poll(() => page.locator("#clip-101 img").evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
    await expect.poll(() => page.locator("#clip-102 img").evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
    const layout = await galleryLayout(page);
    const screenshot = await page.screenshot({ path: testInfo.outputPath(`gallery-${width}px.png`) });
    const endpointPixels = await page.evaluate(async ({ png, images }) => {
      const screenshot = new Image();
      screenshot.src = `data:image/png;base64,${png}`;
      await screenshot.decode();
      const canvas = document.createElement("canvas");
      canvas.width = screenshot.width; canvas.height = screenshot.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(screenshot, 0, 0);
      return images.map((image) => {
        const scale = Math.min(image.width / image.naturalWidth, image.height / image.naturalHeight);
        const renderedWidth = image.naturalWidth * scale, renderedHeight = image.naturalHeight * scale;
        const left = image.x + (image.width - renderedWidth) / 2, top = image.y + (image.height - renderedHeight) / 2;
        const tall = image.naturalHeight > image.naturalWidth;
        return [0.05, 0.95].map((fraction) => {
          const x = left + renderedWidth * (tall ? 0.5 : fraction);
          const y = top + renderedHeight * (tall ? fraction : 0.5);
          return [...context.getImageData(Math.floor(x), Math.floor(y), 1, 1).data].slice(0, 3);
        });
      });
    }, { png: screenshot.toString("base64"), images: [0, 1, 5].map((index) => layout.cards[index].image) });
    const evidence = JSON.stringify({ layout, endpointPixels }, null, 2);
    await writeFile(testInfo.outputPath("gallery-layout.json"), evidence);
    await testInfo.attach("gallery-layout.json", { body: evidence, contentType: "application/json" });
    expectContained(layout);
    expect.soft(layout.cards[0].y).toBe(layout.cards[1].y);
    expect.soft(layout.cards[1].x).toBeGreaterThanOrEqual(layout.cards[0].right);
    expect.soft(layout.scrollHeight).toBeLessThanOrEqual(layout.clientHeight);
    for (const card of layout.cards) {
      expect.soft(card.y, card.id).toBeGreaterThanOrEqual(layout.list.y);
      expect.soft(card.y + card.height, card.id).toBeLessThanOrEqual(layout.list.y + layout.clientHeight);
    }
    for (const endpoints of endpointPixels) {
      expect.soft(endpoints).toEqual([[237, 28, 36], [37, 92, 255]]);
    }
  });
}

test("pinning, opening the menu, and keyboard selection keep the image gallery horizontally contained", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 400, height: 600 });
  await routeImages(page);
  await openApp(page, "flyout", { clips: imageClips });
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(imageClips.length);
  // Gallery tiles show Paste and More only; pinning goes through the menu.
  await page.locator("#clip-102").hover();
  await page.locator("#clip-102").getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Pin/ }).click();
  await expect(page.locator("#clip-102").getByRole("button", { name: "Unpin (Ctrl+P)", exact: true, includeHidden: true })).toBeAttached();
  expectContained(await galleryLayout(page));
  await page.locator("#clip-102").click({ button: "right" });
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(page.getByRole("menu")).toBeInViewport();
  expectContained(await galleryLayout(page));
  await page.keyboard.press("Escape");
  await page.getByRole("listbox").focus();
  for (let i = 0; i < imageClips.length; i++) await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-activedescendant", "clip-120");
  await expect(page.locator("#clip-120")).toBeInViewport();
  const selected = await galleryLayout(page);
  expectContained(selected);
  expect(selected.scrollTop).toBeGreaterThan(0);
  await writeFile(testInfo.outputPath("selected-gallery-layout.json"), JSON.stringify(selected, null, 2));
});

test("arrow keys move through the image grid as it is laid out", async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 600 });
  await routeImages(page);
  await openApp(page, "flyout", { clips: imageClips });
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(imageClips.length);
  const list = page.getByRole("listbox");
  const current = (id: number) => expect(list).toHaveAttribute("aria-activedescendant", `clip-${id}`);
  // Two columns at this width, from the empty search box.
  for (const [key, id] of [["ArrowDown", 103], ["ArrowRight", 104], ["ArrowUp", 102], ["ArrowLeft", 101]] as const) {
    await page.keyboard.press(key);
    await current(id);
  }
  // With text typed, Left and Right stay with the caret; Down still moves by a row.
  await page.getByRole("combobox").fill("image");
  await expect(list).toHaveAttribute("aria-busy", "false");
  await current(101);
  await page.keyboard.press("ArrowLeft");
  await current(101);
  await page.keyboard.press("ArrowDown");
  await current(103);
});

test("four filters wrap in keyboard order and legacy code clips remain accessible from Text", async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 600 });
  await routeImages(page);
  await openApp(page, "flyout", { clips: [
    { id: 1, kind: "text", preview: "Ordinary text" },
    { id: 2, kind: "code", preview: "const legacy = true;" },
    { id: 3, kind: "link", preview: "https://example.test/" },
    { id: 4, kind: "image", preview: "Stored image", blobHash: wideHash },
  ] });
  await expect(page.getByRole("tab")).toHaveCount(4);
  await expect(page.getByRole("tab", { name: /Pinned/ })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Code", exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "All", exact: true }).focus();
  for (const name of ["Text", "Images", "Links", "All"]) {
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("tab", { name, exact: true })).toBeFocused();
    await expect(page.getByRole("tab", { name, exact: true })).toHaveAttribute("aria-selected", "true");
  }
  await page.getByRole("combobox").focus();
  await page.keyboard.press("Control+Shift+Tab");
  await expect(page.getByRole("tab", { name: "Links", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Control+Tab");
  await expect(page.getByRole("tab", { name: "All", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Text", exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(2);
  await expect(page.locator("#clip-2")).toContainText("const legacy = true;");
  await expect(page.locator("#clip-3")).toHaveCount(0);
  await expect(page.locator("#clip-4")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "clips_list").at(-1)?.args.query.tab)).toBe("text");
});
