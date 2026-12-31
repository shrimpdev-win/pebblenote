import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp } from "./mock";

const imageHash = "c".repeat(64);

function clips(count: number, images: boolean) {
  return Array.from({ length: count }, (_, index) => ({
    id: 1001 + index,
    preview: `${images ? "Image" : "Text"} record ${index + 1}`,
    kind: images ? "image" : "text",
    blobHash: images ? imageHash : null,
    width: images ? 200 : null,
    height: images ? 100 : null,
  }));
}

async function openHistory(page: Page, count: number, images: boolean) {
  await page.setViewportSize({ width: 400, height: 600 });
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#36bd74"/></svg>',
  }));
  await openApp(page, "flyout", { clips: clips(count, images) });
  if (images) await page.getByRole("tab", { name: "Images", exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(50);
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
}

async function pagingState(page: Page, tab: "all" | "image") {
  return page.getByRole("listbox").evaluate((list, tab) => {
    const rect = (element: Element) => {
      const { y, bottom, height } = element.getBoundingClientRect();
      return { y, bottom, height };
    };
    return {
      selected: list.getAttribute("aria-activedescendant"),
      ids: [...list.querySelectorAll('[role="option"]')].map((card) => card.id),
      list: rect(list), sentinel: rect(list.lastElementChild!),
      scrollTop: list.scrollTop, clientHeight: list.clientHeight, scrollHeight: list.scrollHeight,
      clientWidth: list.clientWidth, scrollWidth: list.scrollWidth,
      queries: (window as any).__mock.calls
        .filter((call: any) => call.cmd === "clips_list" && call.args.query.tab === tab)
        .map((call: any) => call.args.query),
    };
  }, tab);
}

async function settleScroll(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test("image history crosses the first page boundary using only ArrowDown", async ({ page }, testInfo) => {
  await openHistory(page, 100, true);
  const list = page.getByRole("listbox");
  await list.focus();
  // The grid has two columns, so each press moves two records.
  for (let index = 0; index < 24; index++) await page.keyboard.press("ArrowDown");
  await expect(list).toHaveAttribute("aria-activedescendant", "clip-1049");
  await settleScroll(page);
  const boundary = await pagingState(page, "image");
  await page.keyboard.press("ArrowDown");
  await settleScroll(page);
  const afterArrow = await pagingState(page, "image");
  await writeFile(testInfo.outputPath("keyboard-boundary.json"), JSON.stringify({ boundary, afterArrow }, null, 2));
  await page.screenshot({ path: testInfo.outputPath("keyboard-boundary.png") });
  await expect(list).toHaveAttribute("aria-activedescendant", "clip-1051");
  await expect(page.locator("#clip-1051")).toBeInViewport();
  await expect(page.locator("#clip-1050")).toBeInViewport();
  await expect(page.getByRole("option")).toHaveCount(100);
  expect(afterArrow.scrollWidth).toBeLessThanOrEqual(afterArrow.clientWidth);
});

for (const scenario of [
  { name: "All", tab: "all" as const, count: 121, images: false, offsets: [50, 100] },
  { name: "Images", tab: "image" as const, count: 100, images: true, offsets: [50] },
]) {
  test(`${scenario.name} history automatically loads every page while scrolling and stops at its end`, async ({ page }, testInfo) => {
    await openHistory(page, scenario.count, scenario.images);
    const list = page.getByRole("listbox");
    await list.hover();
    for (const offset of scenario.offsets) {
      await page.mouse.wheel(0, 100_000);
      await expect(page.getByRole("option")).toHaveCount(Math.min(offset + 50, scenario.count));
      await expect(list).toHaveAttribute("aria-busy", "false");
      await expect(page.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    }
    await page.mouse.wheel(0, 100_000);
    await expect(page.locator(`#clip-${1000 + scenario.count}`)).toBeInViewport();
    const end = await pagingState(page, scenario.tab);
    expect(end.ids).toEqual(Array.from({ length: scenario.count }, (_, index) => `clip-${1001 + index}`));
    expect(end.queries.filter((query: any) => query.offset > 0).map((query: any) => query.offset)).toEqual(scenario.offsets);
    expect(end.queries.every((query: any) => query.limit === 51)).toBe(true);
    expect(end.scrollHeight).toBeGreaterThan(end.clientHeight);
    expect(end.scrollWidth).toBeLessThanOrEqual(end.clientWidth);

    // Re-entering the sentinel's viewport at a complete page boundary must not
    // issue an extra empty page request, nor append duplicate records.
    for (let repeat = 0; repeat < 2; repeat++) {
      await page.mouse.wheel(0, -100_000);
      await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
      await page.mouse.wheel(0, 100_000);
      await expect(page.locator(`#clip-${1000 + scenario.count}`)).toBeInViewport();
      await settleScroll(page);
    }
    const revisited = await pagingState(page, scenario.tab);
    expect(revisited.queries).toEqual(end.queries);
    expect(revisited.ids).toEqual(end.ids);
    await writeFile(testInfo.outputPath("paging.json"), JSON.stringify({ end, revisited }, null, 2));
    await page.screenshot({ path: testInfo.outputPath("history-end.png") });
  });
}
