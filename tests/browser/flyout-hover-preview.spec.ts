import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp } from "./mock";

// Real React, images and pointer/keyboard events; native lifecycle and clip actions
// use the test IPC transport. This does not exercise an actual Windows window.
const wide = "a".repeat(64), tall = "b".repeat(64), broken = "c".repeat(64), delayed = "d".repeat(64);
const popupSelector = "[data-image-hover-preview]";
const popup = (page: Page) => page.locator(popupSelector);
const clips = Array.from({ length: 20 }, (_, index) => ({
  id: index + 1, kind: index === 1 ? "files" : "image", blobHash: index % 2 ? tall : wide,
  preview: index === 1 ? "C:\\Images\\Portrait.png" : `Image ${index + 1}`,
  width: index % 2 ? 120 : 1200, height: index % 2 ? 1200 : 120,
}));

function svg(portrait: boolean) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${portrait ? 120 : 1200}" height="${portrait ? 1200 : 120}"><rect width="100%" height="100%" fill="#36bd74"/><rect width="${portrait ? 120 : 240}" height="${portrait ? 240 : 120}" fill="#ed1c24"/><rect x="${portrait ? 0 : 960}" y="${portrait ? 960 : 0}" width="${portrait ? 120 : 240}" height="${portrait ? 240 : 120}" fill="#255cff"/></svg>`;
}

async function routeImages(page: Page) {
  const previews: string[] = [];
  await page.route("http://mmblob.localhost/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/preview/")) previews.push(url);
    await route.fulfill({ contentType: "image/svg+xml", headers: { "Cache-Control": "public,max-age=3600" }, body: svg(url.endsWith(tall)) });
  });
  return previews;
}

const calls = (page: Page, cmd: string) => page.evaluate((cmd) =>
  (window as any).__mock.calls.filter((call: any) => call.cmd === cmd), cmd);

async function hoverImage(page: Page, id: number, side: "left" | "right" | "center" = "center") {
  await page.mouse.move(0, 0);
  const image = page.locator(`#clip-${id} img`);
  await image.scrollIntoViewIfNeeded();
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
  const bounds = (await image.boundingBox())!;
  const point = { x: bounds.x + bounds.width * (side === "left" ? 0.05 : side === "right" ? 0.95 : 0.5), y: bounds.y + bounds.height / 2 };
  await page.mouse.move(point.x, point.y);
  await expect(popup(page)).toHaveAttribute("data-image-hover-source", String(id));
  await expect(popup(page)).toBeVisible();
  return point;
}

test("brief thumbnail passes cancel the preview and a full hover waits exactly 225 ms", async ({ page }) => {
  // Freeze browser timers, not the Playwright transport: a loaded runner can spend
  // more than 225 ms returning from hover() before a real-time 120 ms wait starts.
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  const previews = await routeImages(page);
  await openApp(page, "flyout", { clips: clips.slice(0, 2) });
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.clock.pauseAt(new Date("2026-01-02T00:00:00Z"));
  const thumbnail = page.locator("#clip-1 img");
  await thumbnail.hover();
  await page.clock.runFor(120);
  await expect(popup(page)).toHaveCount(0);
  expect(previews).toHaveLength(0);
  await page.mouse.move(0, 0);
  await page.clock.runFor(300);
  expect(previews).toHaveLength(0);
  await thumbnail.hover();
  await page.clock.runFor(224);
  await expect(popup(page)).toHaveCount(0);
  expect(previews).toHaveLength(0);
  await page.clock.runFor(1);
  await expect(popup(page)).toHaveAttribute("data-image-hover-source", "1");
  await expect(popup(page)).toBeVisible();
  expect(previews.length).toBeGreaterThanOrEqual(1);
});

test("images and file thumbnails open once without pointer-move churn", async ({ page }, testInfo) => {
  const requestedAt: number[] = [];
  page.on("request", (request) => { if (request.url().includes("/preview/")) requestedAt.push(Date.now()); });
  const previews = await routeImages(page);
  await openApp(page, "flyout", { clips: [...clips.slice(0, 2), { id: 30, kind: "text", preview: "Ordinary text" }] });
  await expect(page.getByRole("option")).toHaveCount(3);
  const beforeQueries = (await calls(page, "clips_list")).length;
  await page.locator("#clip-1 img").evaluate((el) => el.addEventListener("pointerover", () => { (window as any).hoverStartedAt = Date.now(); }, { once: true }));
  await hoverImage(page, 1);
  const requestDelay = requestedAt[0] - await page.evaluate(() => (window as any).hoverStartedAt as number);
  expect(requestDelay).toBeGreaterThanOrEqual(200);
  // page.route disables HTTP caching. The preload and DOM image can therefore
  // each request the URL; native immutable blob caching is outside this fixture.
  expect(previews.length).toBeGreaterThanOrEqual(1);
  expect(previews.length).toBeLessThanOrEqual(2);
  expect(previews.every((url) => url === `http://mmblob.localhost/preview/${wide}`)).toBe(true);
  const displayedRequests = previews.length;
  await expect(popup(page).locator("img")).toHaveAttribute("src", previews[0]);
  await expect(popup(page)).toHaveText("");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.evaluate((selector) => {
    const target = window as any;
    target.hoverNode = document.querySelector(selector);
    target.hoverMutations = 0;
    target.hoverObserver = new MutationObserver((records) => { target.hoverMutations += records.length; });
    target.hoverObserver.observe(target.hoverNode, { attributes: true, childList: true, subtree: true });
  }, popupSelector);
  const box = (await page.locator("#clip-1 img").boundingBox())!;
  for (let index = 0; index < 12; index++) await page.mouse.move(box.x + box.width * (0.3 + index * 0.025), box.y + box.height / 2);
  expect(await page.evaluate((selector) => ({ same: (window as any).hoverNode === document.querySelector(selector), mutations: (window as any).hoverMutations }), popupSelector)).toEqual({ same: true, mutations: 0 });
  expect(previews).toHaveLength(displayedRequests);
  expect(await calls(page, "clips_list")).toHaveLength(beforeQueries);
  await hoverImage(page, 2);
  const fileRequests = previews.length;
  await expect(popup(page).locator("img")).toHaveAttribute("src", `http://mmblob.localhost/preview/${tall}`);
  await page.locator("#clip-30").hover();
  await expect(popup(page)).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(previews).toHaveLength(fileRequests);
  expect(await calls(page, "clip_paste")).toHaveLength(0);
  expect(await calls(page, "flyout_hide")).toHaveLength(0);
  await writeFile(testInfo.outputPath("hover-requests.json"), JSON.stringify({ requestDelayMs: requestDelay, displayedRequests, fileRequests, previews,
    cacheLimit: "Playwright routing disables HTTP caching; preload and DOM image may each request the immutable preview URL." }, null, 2));
});

for (const viewport of [{ width: 320, height: 360, fontSize: 20 }, { width: 396, height: 616, fontSize: 13 }, { width: 900, height: 700, fontSize: 13 }]) {
  test(`${viewport.width}px/font${viewport.fontSize}: wide and tall previews fit both viewport edges with intact image ends`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await routeImages(page);
    await openApp(page, "flyout", { theme: "aurora", fontSize: viewport.fontSize, clips });
    await page.getByRole("tab", { name: "Images", exact: true }).click();
    await expect(page.getByRole("option")).toHaveCount(20);
    const evidence = [];
    for (const [id, side] of [[1, "left"], [2, "right"], [19, "left"], [20, "right"]] as const) {
      const point = await hoverImage(page, id, side);
      const measured = await popup(page).evaluate((el) => {
        const bounds = (node: Element) => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; };
        const image = el.querySelector("img")!;
        return { popup: bounds(el), image: bounds(image), natural: { width: image.naturalWidth, height: image.naturalHeight },
          fit: getComputedStyle(image).objectFit, pointerEvents: getComputedStyle(el).pointerEvents, shadow: getComputedStyle(el).boxShadow,
          intercepts: !!document.elementFromPoint(el.getBoundingClientRect().x + el.clientWidth / 2, el.getBoundingClientRect().y + el.clientHeight / 2)?.closest("[data-image-hover-preview]") };
      });
      expect(measured.popup.x).toBeGreaterThanOrEqual(0);
      expect(measured.popup.y).toBeGreaterThanOrEqual(0);
      expect(measured.popup.right).toBeLessThanOrEqual(viewport.width + 0.1);
      expect(measured.popup.bottom).toBeLessThanOrEqual(viewport.height + 0.1);
      expect(measured.fit).toBe("contain");
      expect(measured.pointerEvents).toBe("none");
      expect(measured.intercepts).toBe(false);
      expect(measured.shadow).toBe("none");
      // CSS zoom can round the border to a physical pixel. object-fit:contain
      // letterboxes that difference; sample the actual fitted image, not its box.
      const scale = Math.min(measured.image.width / measured.natural.width, measured.image.height / measured.natural.height);
      const rendered = { x: measured.image.x + (measured.image.width - measured.natural.width * scale) / 2,
        y: measured.image.y + (measured.image.height - measured.natural.height * scale) / 2,
        width: measured.natural.width * scale, height: measured.natural.height * scale };
      if (point.y - measured.popup.height - 12 >= 8 * viewport.fontSize / 13) {
        expect(measured.popup.bottom).toBeCloseTo(point.y - 12, 0);
      }
      const png = await page.screenshot(id % 2 === 0 ? { path: testInfo.outputPath(`preview-${id < 10 ? "top" : "bottom"}.png`) } : {});
      const pixels = await page.evaluate(async ({ png, image }) => {
        const screenshot = new Image(); screenshot.src = `data:image/png;base64,${png}`; await screenshot.decode();
        const canvas = document.createElement("canvas"); canvas.width = screenshot.width; canvas.height = screenshot.height;
        const context = canvas.getContext("2d")!; context.drawImage(screenshot, 0, 0);
        const portrait = image.height > image.width;
        return [0.1, 0.9].map((fraction) => [...context.getImageData(Math.floor(image.x + image.width * (portrait ? 0.5 : fraction)), Math.floor(image.y + image.height * (portrait ? fraction : 0.5)), 1, 1).data].slice(0, 3));
      }, { png: png.toString("base64"), image: rendered });
      expect(pixels).toEqual([[237, 28, 36], [37, 92, 255]]);
      evidence.push({ id, point, ...measured, rendered, pixels });
    }
    await writeFile(testInfo.outputPath("hover-geometry.json"), JSON.stringify(evidence, null, 2));
  });
}

test("hover is cancelled by leaving, scrolling, resize, filters, settings, hidden lifecycle and focus loss", async ({ page }) => {
  await page.setViewportSize({ width: 396, height: 616 });
  await routeImages(page);
  await openApp(page, "flyout", { clips });
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  const dismissals: [string, () => Promise<unknown>][] = [
    ["leave", () => page.mouse.move(0, 0)],
    ["wheel", () => page.mouse.wheel(0, 200)],
    ["scroll", () => page.getByRole("listbox").evaluate((el) => { el.scrollTop += 80; })],
    ["resize", () => page.setViewportSize({ width: 420, height: 616 })],
    ["blur", () => page.evaluate(() => window.dispatchEvent(new Event("blur")))],
    ["hidden", () => page.evaluate(() => (window as any).__mock.emit("flyout://hidden", null))],
    ["visibility", () => page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, value: true }); document.dispatchEvent(new Event("visibilitychange")); delete (document as any).hidden; })],
    ["settings", () => page.evaluate(() => { const m = (window as any).__mock; m.settings.fontSize = 16; m.emit("settings://changed", { ...m.settings }); })],
    ["shown", () => page.evaluate(() => (window as any).__mock.emit("flyout://shown", { reset: false }))],
  ];
  for (const [name, dismiss] of dismissals) {
    await hoverImage(page, 1);
    await dismiss();
    await expect(popup(page), name).toHaveCount(0);
  }
  await hoverImage(page, 1);
  await page.getByRole("combobox").fill("Image 19");
  await expect(popup(page)).toHaveCount(0);
  await expect(page.getByRole("option")).toHaveCount(1);
  await hoverImage(page, 19);
  await page.getByRole("tab", { name: "Text", exact: true }).click();
  await expect(popup(page)).toHaveCount(0);
  await page.getByRole("combobox").fill("");
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await hoverImage(page, 1);
  await page.getByRole("switch").click();
  await expect(popup(page)).toHaveCount(0);
  await expect(page.getByRole("option")).toHaveCount(0);
});

test("hover does not intercept selection or drag and closes for menus and the existing Space image viewer", async ({ page }) => {
  await routeImages(page);
  await openApp(page, "flyout", { clips: clips.slice(0, 2) });
  const point = await hoverImage(page, 2);
  await page.mouse.click(point.x, point.y);
  await expect(popup(page)).toHaveCount(0);
  await expect(page.locator("#clip-2")).toHaveAttribute("aria-selected", "true");
  await hoverImage(page, 2);
  await page.locator("#clip-2 img").click({ button: "right" });
  await expect(popup(page)).toHaveCount(0);
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("listbox").focus();
  await hoverImage(page, 2);
  await page.keyboard.press("Space");
  await expect(popup(page)).toHaveCount(0);
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog").locator("img")).toHaveAttribute("src", `http://mmblob.localhost/preview/${tall}`);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const start = await hoverImage(page, 1);
  await page.mouse.down();
  await expect(popup(page)).toHaveCount(0);
  await page.mouse.move(start.x + 60, start.y + 15, { steps: 5 });
  await page.mouse.up();
  expect((await calls(page, "clip_drop_to_desktop")).map((call: any) => call.args)).toEqual([{ id: 1 }]);
  expect(await calls(page, "clip_paste")).toHaveLength(0);
  expect(await calls(page, "flyout_hide")).toHaveLength(0);
});

test("failed or cancelled image loads never leave an empty popup or resurrect a stale source", async ({ page }) => {
  let pending: (() => Promise<void>) | undefined;
  let requests = 0;
  await page.route("http://mmblob.localhost/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/preview/")) {
      requests++;
      if (url.endsWith(broken)) { await route.fulfill({ status: 404, body: "missing" }); return; }
      if (url.endsWith(delayed)) {
        await new Promise<void>((resolve) => { pending = async () => { await route.fulfill({ contentType: "image/svg+xml", body: svg(false) }); resolve(); }; });
        return;
      }
    }
    await route.fulfill({ contentType: "image/svg+xml", body: svg(url.endsWith(tall)) });
  });
  await openApp(page, "flyout", { clips: [
    { id: 1, kind: "image", blobHash: broken }, { id: 2, kind: "image", blobHash: delayed }, clips[1],
  ].map((clip, index) => ({ ...clip, id: index + 1 })) });
  await page.locator("#clip-1 img").hover();
  await expect.poll(() => requests).toBe(1);
  await page.waitForTimeout(150);
  await expect(popup(page)).toHaveCount(0);
  await page.locator("#clip-2 img").hover();
  await expect.poll(() => !!pending).toBe(true);
  await expect(popup(page)).toHaveCount(0);
  await hoverImage(page, 3);
  await pending!();
  await page.waitForTimeout(150);
  await expect(popup(page)).toHaveAttribute("data-image-hover-source", "3");
  await expect(popup(page).locator("img")).toHaveAttribute("src", `http://mmblob.localhost/preview/${tall}`);
  await page.mouse.move(0, 0);
  await expect(popup(page)).toHaveCount(0);
});
