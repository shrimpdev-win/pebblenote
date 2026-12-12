import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp } from "./mock";

// Playwright's default headless --hide-scrollbars removes the hit target tested
// below. Keep native Chromium scrollbar painting and input enabled for this file.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

// The viewport is the browser's client area. Native Windows shadow insets and
// transparent-pixel hit testing are outside this mocked transport regression.
const clips = Array.from({ length: 20 }, (_, index) => ({ id: index + 1, kind: "text", preview: `Scrollable record ${index + 1}\nSecond line of content` }));
const sizes = [{ width: 320, height: 360 }, { width: 396, height: 616 }, { width: 900, height: 700 }];

async function fontSize(page: Page, value: number) {
  await page.evaluate((fontSize) => {
    const mock = (window as any).__mock;
    mock.settings.fontSize = fontSize;
    mock.emit("settings://changed", { ...mock.settings });
  }, value);
  await expect.poll(() => page.evaluate(() => Number(document.documentElement.style.zoom || 1))).toBeCloseTo(value / 13, 5);
}

async function bounds(page: Page, note = false) {
  return page.evaluate((note) => {
    const surface = note ? document.querySelector("[data-note-surface]")! : document.querySelector('[role="listbox"]')!.parentElement!;
    const rect = surface.getBoundingClientRect();
    return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height,
      viewport: { width: innerWidth, height: innerHeight }, shadow: getComputedStyle(surface).boxShadow,
      scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
      scrollHeight: document.documentElement.scrollHeight, clientHeight: document.documentElement.clientHeight };
  }, note);
}

async function edgeAlpha(page: Page, png: Buffer) {
  return page.evaluate(async (png) => {
    const image = new Image(); image.src = `data:image/png;base64,${png}`; await image.decode();
    const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
    const ctx = canvas.getContext("2d")!; ctx.drawImage(image, 0, 0);
    return [[canvas.width / 2, 0], [canvas.width / 2, canvas.height - 1], [0, canvas.height / 2], [canvas.width - 1, canvas.height / 2]]
      .map(([x, y]) => ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data[3]);
  }, png.toString("base64"));
}

function expectFullClientArea(measured: Awaited<ReturnType<typeof bounds>>) {
  expect(measured.x).toBeCloseTo(0, 1);
  expect(measured.y).toBeCloseTo(0, 1);
  expect(measured.right).toBeCloseTo(measured.viewport.width, 1);
  expect(measured.bottom).toBeCloseTo(measured.viewport.height, 1);
  expect(measured.shadow).toBe("none");
  expect(measured.scrollWidth).toBeLessThanOrEqual(measured.clientWidth + 1);
  expect(measured.scrollHeight).toBeLessThanOrEqual(measured.clientHeight + 1);
}

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
  test(`${theme}: visible flyout panel reaches every client edge without transparent resize gutters`, async ({ page }, testInfo) => {
    await openApp(page, "flyout", { theme, clips });
    const evidence = [];
    for (const value of [13, 16, 20]) {
      await fontSize(page, value);
      for (const viewport of sizes) {
        await page.setViewportSize(viewport);
        await page.mouse.move(0, 0);
        const measured = await bounds(page);
        expectFullClientArea(measured);
        const screenshot = await page.screenshot({ omitBackground: true,
          path: theme === "fluent" && value !== 16 && viewport.width !== 900 ? testInfo.outputPath(`flyout-${viewport.width}-font${value}.png`) : undefined });
        const alpha = await edgeAlpha(page, screenshot);
        // Rounded corners are intentional. Midpoints must be visible right up to
        // each edge, with no transparent input strip beyond the painted panel.
        for (const value of alpha) expect(value).toBeGreaterThan(0);
        evidence.push({ fontSize: value, ...measured, alpha });
      }
    }
    await writeFile(testInfo.outputPath("visible-client-bounds.json"), JSON.stringify(evidence, null, 2));
  });
}

test("the inside resize rim leaves the list scrollbar and last record accessible at both text sizes", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 396, height: 616 });
  await openApp(page, "flyout", { clips });
  const list = page.getByRole("listbox");
  const evidence = [];
  for (const value of [13, 20]) {
    await fontSize(page, value);
    await list.evaluate((el) => { el.scrollTop = 0; });
    const measured = await list.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const zoom = Number(document.documentElement.style.zoom || 1);
      const scrollbarWidth = (el.offsetWidth - el.clientWidth) * zoom;
      const x = rect.right - scrollbarWidth / 2, y = rect.top + rect.height * 0.8;
      const hit = document.elementFromPoint(x, y);
      return { x, y, scrollbarWidth, rightGap: innerWidth - rect.right, bottomGap: innerHeight - rect.bottom,
        targetIsList: hit === el, resize: hit?.closest("[data-resize-direction]")?.getAttribute("data-resize-direction") ?? null };
    });
    expect(measured.scrollbarWidth).toBeGreaterThan(0);
    expect(measured.rightGap).toBeGreaterThanOrEqual(4 * value / 13 - 0.1);
    expect(measured.bottomGap).toBeGreaterThanOrEqual(4 * value / 13 - 0.1);
    expect(measured.targetIsList).toBe(true);
    expect(measured.resize).toBeNull();
    await page.mouse.click(measured.x, measured.y);
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const last = page.locator("#clip-20");
    await expect(last).toBeInViewport();
    const card = (await last.boundingBox())!;
    const viewport = (await list.boundingBox())!;
    expect(card.y + card.height).toBeLessThanOrEqual(viewport.y + viewport.height);
    await last.click();
    await expect(last).toHaveAttribute("aria-selected", "true");
    expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "plugin:window|start_resize_dragging"))).toHaveLength(0);
    evidence.push({ fontSize: value, ...measured });
  }
  await writeFile(testInfo.outputPath("scrollbar-interaction.json"), JSON.stringify(evidence, null, 2));
});

test("opaque notes retain a full client surface at each theme and text size", async ({ page }, testInfo) => {
  const evidence = [];
  for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
    await openApp(page, "note-1", { theme, note: { bgOpacity: 100, bgTransparent: false } });
    for (const value of [13, 20]) {
      await fontSize(page, value);
      for (const viewport of sizes.slice(0, 2)) {
        await page.setViewportSize(viewport);
        const measured = await bounds(page, true);
        expectFullClientArea(measured);
        const alpha = await edgeAlpha(page, await page.screenshot({ omitBackground: true }));
        expect(alpha).toEqual([255, 255, 255, 255]);
        evidence.push({ theme, fontSize: value, ...measured, alpha });
      }
    }
  }
  await writeFile(testInfo.outputPath("note-client-bounds.json"), JSON.stringify(evidence, null, 2));
});
