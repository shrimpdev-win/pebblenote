import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp } from "./mock";

// Browser tests verify DOM hit targets and native IPC arguments. They do not
// resize an actual Windows window or prove native transparent-pixel hit testing.
const resizeCommand = "plugin:window|start_resize_dragging";
const directions = ["North", "NorthEast", "East", "SouthEast", "South", "SouthWest", "West", "NorthWest"];
const wide = "a".repeat(64), tall = "b".repeat(64);
const clips = Array.from({ length: 20 }, (_, index) => ({
  id: index + 1, kind: index === 3 ? "files" : "image", blobHash: index % 2 ? tall : wide,
  preview: index === 0 ? "Needle unique image" : `Stored image ${index + 1}`,
  width: index % 2 ? 80 : 1600, height: index % 2 ? 1600 : 80,
  sourceExe: `${"LongImageApplication".repeat(12)}.exe`,
}));

async function routeImages(page: Page) {
  await page.route("http://mmblob.localhost/**", (route) => {
    const portrait = route.request().url().endsWith(tall);
    return route.fulfill({ contentType: "image/svg+xml", body:
      `<svg xmlns="http://www.w3.org/2000/svg" width="${portrait ? 80 : 1600}" height="${portrait ? 1600 : 80}"><rect width="100%" height="100%" fill="#36bd74"/></svg>`,
    });
  });
}

const calls = (page: Page, command: string) => page.evaluate((command) =>
  (window as any).__mock.calls.filter((call: any) => call.cmd === command), command);

async function layout(page: Page) {
  return page.getByRole("listbox").evaluate((list) => {
    const bounds = (element: Element) => {
      const r = element.getBoundingClientRect();
      return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const controls = [...document.querySelectorAll('header button, header input')].map((element) => {
      const r = element.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return { ...bounds(element), name: element.getAttribute("aria-label") ?? element.textContent,
        hit: element === hit || element.contains(hit), resize: !!hit?.closest("[data-resize-direction]") };
    });
    return {
      viewport: { width: innerWidth, height: innerHeight },
      document: { width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth },
      panelShadow: getComputedStyle(list.parentElement!).boxShadow,
      list: { ...bounds(list), clientWidth: list.clientWidth, scrollWidth: list.scrollWidth, scrollTop: list.scrollTop },
      controls,
      cards: [...list.querySelectorAll('[role="option"]')].map((card) => ({
        ...bounds(card), fit: getComputedStyle(card.querySelector("img")!).objectFit, shadow: getComputedStyle(card).boxShadow,
        image: bounds(card.querySelector("img")!),
      })),
    };
  });
}

test("eight edge and corner targets send exact resize directions at normal and enlarged text", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 396, height: 616 });
  await openApp(page, "flyout", { theme: "aurora" });
  const evidence = [];
  for (const fontSize of [13, 20]) {
    await page.evaluate((fontSize) => {
      const mock = (window as any).__mock;
      mock.settings.fontSize = fontSize;
      mock.emit("settings://changed", { ...mock.settings });
    }, fontSize);
    const z = fontSize / 13;
    await expect.poll(() => page.evaluate(() => Number(document.documentElement.style.zoom || 1))).toBeCloseTo(z, 5);
    const points = [
      [198, 2 * z], [396 - 34 * z, 2 * z], [396 - 2 * z, 308], [396 - 34 * z, 616 - 2 * z],
      [198, 616 - 2 * z], [34 * z, 616 - 2 * z], [2 * z, 308], [34 * z, 2 * z],
    ];
    for (const [index, direction] of directions.entries()) {
      const [x, y] = points[index];
      const hit = await page.evaluate(({ x, y }) => {
        const element = document.elementFromPoint(x, y);
        return { direction: element?.getAttribute("data-resize-direction"), cursor: element ? getComputedStyle(element).cursor : null };
      }, { x, y });
      expect(hit.direction).toBe(direction);
      expect(hit.cursor).toMatch(/resize$/);
      await page.mouse.click(x, y);
      evidence.push({ fontSize, direction, x, y, hit });
    }
  }
  expect((await calls(page, resizeCommand)).map((call: any) => call.args)).toEqual(
    [...directions, ...directions].map((value) => ({ label: "flyout", value })),
  );
  expect(await calls(page, "plugin:window|start_dragging")).toHaveLength(0);
  expect(await calls(page, "clip_drop_to_desktop")).toHaveLength(0);
  expect(await calls(page, "flyout_hide")).toHaveLength(0);
  await expect(page.locator('[data-resize-direction="SouthEast"]')).toHaveAttribute("title", "Drag an edge or corner to resize");
  expect(await page.locator('[data-resize-direction="SouthEast"]').evaluate((el) => ({ content: getComputedStyle(el, "::after").content, background: getComputedStyle(el, "::after").backgroundImage }))).toEqual({ content: "none", background: "none" });
  await writeFile(testInfo.outputPath("resize-directions.json"), JSON.stringify(evidence, null, 2));
});

test("resize ignores non-primary buttons and reports native failures without hiding", async ({ page }) => {
  await openApp(page, "flyout");
  const edge = page.locator('[data-resize-direction="East"]');
  for (const button of [1, 2]) {
    await edge.dispatchEvent("pointerdown", { button, buttons: button === 1 ? 4 : 2, isPrimary: true, pointerType: "mouse" });
  }
  await edge.dispatchEvent("pointerdown", { button: 0, buttons: 1, isPrimary: false, pointerType: "touch" });
  expect(await calls(page, resizeCommand)).toHaveLength(0);
  await page.evaluate((command) => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === command) {
        target.__mock.calls.push({ cmd, args });
        throw new Error("injected_resize_error");
      }
      return invoke(cmd, args);
    };
  }, resizeCommand);
  await edge.click();
  await expect(page.getByRole("status")).toContainText("injected_resize_error");
  expect(await calls(page, resizeCommand)).toHaveLength(1);
  expect(await calls(page, "flyout_hide")).toHaveLength(0);
});

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
  test(`${theme}: minimum, default and wide flyouts fit with normal and large text`, async ({ page }, testInfo) => {
    await routeImages(page);
    const evidence = [];
    for (const fontSize of [13, 20]) {
      const language = fontSize === 20 ? "ko" : "en";
      await openApp(page, "flyout", { theme, fontSize, mode: fontSize === 20 ? "dark" : "light", clips,
        settings: { language, resolvedLanguage: language },
      });
      await page.getByRole("tab", { name: language === "ko" ? "이미지" : "Images", exact: true }).click();
      await expect(page.getByRole("option")).toHaveCount(clips.length);
      for (const viewport of [{ width: 320, height: 360 }, { width: 396, height: 616 }, { width: 900, height: 700 }]) {
        await page.setViewportSize(viewport);
        await expect(page.getByRole("combobox")).toBeVisible();
        await expect(page.getByRole("tab", { name: language === "ko" ? "이미지" : "Images", exact: true })).toHaveAttribute("aria-selected", "true");
        const measured = await layout(page);
        expect(measured.document.scrollWidth).toBeLessThanOrEqual(measured.document.width + 1);
        expect(measured.list.scrollWidth).toBeLessThanOrEqual(measured.list.clientWidth + 1);
        expect(measured.list.height).toBeGreaterThan(40);
        expect(measured.list.bottom).toBeLessThanOrEqual(viewport.height);
        expect(measured.panelShadow).toBe("none");
        for (const control of measured.controls) {
          expect(control.x, control.name ?? "control").toBeGreaterThanOrEqual(0);
          expect(control.right, control.name ?? "control").toBeLessThanOrEqual(viewport.width);
          expect(control.bottom, control.name ?? "control").toBeLessThanOrEqual(viewport.height);
          expect(control.hit, control.name ?? "control").toBe(true);
          expect(control.resize, control.name ?? "control").toBe(false);
        }
        for (const card of measured.cards) {
          expect(card.x).toBeGreaterThanOrEqual(measured.list.x);
          expect(card.right).toBeLessThanOrEqual(measured.list.right);
          expect(card.fit).toBe("contain");
          expect(card.shadow).toBe("none");
        }
        const columns = measured.cards.filter((card) => card.y === measured.cards[0].y).length;
        expect(columns).toBe(fontSize === 20 ? (viewport.width === 900 ? 4 : 1) : (viewport.width === 900 ? 6 : 2));
        expect(measured.cards[0].image.bottom).toBeLessThanOrEqual(measured.list.bottom);
        evidence.push({ fontSize, language, columns, ...measured });
        if ((theme === "fluent" || theme === "aurora") && (viewport.width === 320 || viewport.width === 900)) {
          await page.screenshot({ path: testInfo.outputPath(`${theme}-${viewport.width}px-font${fontSize}.png`), omitBackground: true });
        }
      }
    }
    await writeFile(testInfo.outputPath("responsive-layouts.json"), JSON.stringify(evidence, null, 2));
  });
}

test("resize targets leave search, title dragging, scrolling, card dragging and context actions intact", async ({ page }) => {
  await page.setViewportSize({ width: 396, height: 616 });
  await routeImages(page);
  await openApp(page, "flyout", { clips });
  const search = page.getByRole("combobox");
  await search.fill("needle");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.setViewportSize({ width: 600, height: 500 });
  await expect(search).toHaveValue("needle");
  await expect(page.locator("#clip-1")).toHaveAttribute("aria-selected", "true");
  await search.fill("");
  await expect(page.getByRole("option")).toHaveCount(20);
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await expect(page.locator("#clip-1 img")).toHaveCSS("object-fit", "contain");
  await page.locator("#clip-1").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy Ctrl+C", exact: true }).click();
  expect((await calls(page, "clip_copy")).at(-1)?.args).toEqual({ id: 1 });
  const list = page.getByRole("listbox");
  await list.hover();
  await page.mouse.wheel(0, 1500);
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await list.evaluate((el) => { el.scrollTop = 0; });
  const card = (await page.locator("#clip-1 img").boundingBox())!;
  await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
  await page.mouse.down();
  await page.mouse.move(card.x + card.width / 2 + 20, card.y + card.height / 2 + 20, { steps: 4 });
  await page.mouse.up();
  expect((await calls(page, "clip_drop_to_desktop")).at(-1)?.args).toEqual({ id: 1 });
  await page.locator('header [class*="_title_"] > span').click();
  expect(await calls(page, "plugin:window|start_dragging")).toHaveLength(1);
  expect(await calls(page, resizeCommand)).toHaveLength(0);
  expect(await calls(page, "flyout_hide")).toHaveLength(0);
});

test("minimum window at large text keeps the image menu scrollable and closes it on resizing", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 360 });
  await routeImages(page);
  await openApp(page, "flyout", { fontSize: 20, clips });
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await page.locator("#clip-1").click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu).toHaveCSS("box-shadow", "none");
  const measured = await menu.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  });
  expect(measured.x).toBeGreaterThanOrEqual(0);
  expect(measured.y).toBeGreaterThanOrEqual(0);
  expect(measured.right).toBeLessThanOrEqual(320);
  expect(measured.bottom).toBeLessThanOrEqual(360);
  expect(measured.scrollWidth).toBeLessThanOrEqual(measured.clientWidth);
  expect(measured.scrollHeight).toBeGreaterThan(measured.clientHeight);
  await page.keyboard.press("End");
  const remove = page.getByRole("menuitem", { name: "Delete Del", exact: true });
  await expect(remove).toBeFocused();
  await expect(remove).toBeInViewport();
  await expect.poll(() => menu.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.screenshot({ path: testInfo.outputPath("minimum-large-text-menu.png"), omitBackground: true });
  await remove.click();
  // Deletion waits for the undo window (PRD-0.2 D-03); undo restores the clip untouched.
  await expect(page.locator("#clip-1")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.locator("#clip-1")).toHaveCount(1);
  expect(await calls(page, "clip_delete")).toEqual([]);
  await page.locator("#clip-1").click({ button: "right" });
  await page.mouse.click(160, 2);
  await expect(menu).toHaveCount(0);
  expect((await calls(page, resizeCommand)).at(-1)?.args.value).toBe("North");
  await page.locator("#clip-1").click({ button: "right" });
  await expect(menu).toBeVisible();
  await page.setViewportSize({ width: 396, height: 616 });
  await expect(menu).toHaveCount(0);
  expect(await calls(page, "flyout_hide")).toHaveLength(0);
  await writeFile(testInfo.outputPath("minimum-menu-layout.json"), JSON.stringify(measured, null, 2));
});
