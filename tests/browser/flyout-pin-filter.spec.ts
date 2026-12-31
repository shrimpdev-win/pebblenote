import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

const hash = "d".repeat(64);
const fixtures = ["text", "code", "image", "files", "link"].flatMap((kind, index) => [true, false].map((pinned, pinIndex) => ({
  id: index * 2 + pinIndex + 1, kind, pinned, preview: `Needle ${kind} ${pinned ? "saved" : "ordinary"}`,
  blobHash: ["image", "files"].includes(kind) ? hash : null,
  width: 160, height: 80,
})));

async function openHistory(page: Page, clips = fixtures, settings: object = {}) {
  await page.setViewportSize({ width: 396, height: 616 });
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="80"><rect width="160" height="80" fill="#36bd74"/></svg>',
  }));
  await openApp(page, "flyout", { clips, settings });
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-busy", "false");
}

const pinFilter = (page: Page) => page.getByRole("switch", { name: "Pinned only", exact: true });
const calls = (page: Page, cmd: string) => page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd), cmd);
const shownIds = (page: Page) => page.getByRole("option").evaluateAll((rows) => rows.map((row) => row.id));

for (const tab of ["All", "Images"]) {
  test(`${tab} keeps successive new images ahead of pinned images in history and search`, async ({ page }) => {
    const clips = [
      { id: 34, kind: "text", pinned: false, preview: "Other text", blobHash: null, width: 0, height: 0, lastUsedAt: 25 },
      ...[
        { id: 31, lastUsedAt: 20 },
        { id: 33, lastUsedAt: 10 },
        { id: 32, lastUsedAt: 20 },
      ].map((item) => ({ ...item, kind: "image", pinned: true, preview: `Needle saved image ${item.id}`, blobHash: item.id.toString(16).padStart(64, "0"), width: 160, height: 80 })),
    ];
    await openHistory(page, clips);
    await page.getByRole("tab", { name: tab, exact: true }).click();
    const saved = ["clip-32", "clip-31", "clip-33"];
    const previous = [...(tab === "All" ? ["clip-34"] : []), ...saved];
    await expect.poll(() => shownIds(page)).toEqual(previous);
    const newest: string[] = [];
    for (const item of [{ id: 35, lastUsedAt: 30 }, { id: 36, lastUsedAt: 30 }, { id: 37, lastUsedAt: 40 }]) {
      await page.evaluate((item) => {
        const mock = (window as any).__mock;
        mock.clips.push({ ...mock.clips.find((clip: any) => clip.kind === "image"), ...item, pinned: false, preview: `Needle new image ${item.id}`, blobHash: item.id.toString(16).padStart(64, "0") });
        mock.emit("clip://added", { id: item.id });
      }, item);
      newest.unshift(`clip-${item.id}`);
      await expect.poll(() => shownIds(page)).toEqual([...newest, ...previous]);
    }

    await page.getByRole("combobox").fill("Needle");
    await expect.poll(() => shownIds(page)).toEqual([...newest, ...saved]);
    await pinFilter(page).click();
    await expect.poll(() => shownIds(page)).toEqual(saved);
    expect((await calls(page, "clips_list")).at(-1).args.query).toMatchObject({ tab: tab === "All" ? "all" : "image", query: "Needle", pinnedOnly: true });
    await pinFilter(page).click();
    await expect.poll(() => shownIds(page)).toEqual([...newest, ...saved]);
    expect(await page.evaluate(() => (window as any).__mock.clips.filter((clip: any) => clip.pinned).map((clip: any) => clip.id).sort((a: number, b: number) => a - b))).toEqual([31, 32, 33]);
    expect(await calls(page, "clip_pin")).toEqual([]);
    expect(await calls(page, "clips_pin_many")).toEqual([]);
  });
}

test("four tabs remember independent pinned-only choices without changing item pins or window topmost", async ({ page }, testInfo) => {
  await openHistory(page);
  await expect(page.getByRole("tab")).toHaveCount(4);
  await expect(page.getByRole("tab", { name: /Pinned/ })).toHaveCount(0);
  const states = [];
  for (const [name, total, filtered] of [["All", 10, 5], ["Text", 4, 2], ["Images", 4, 2], ["Links", 2, 1]] as const) {
    await page.getByRole("tab", { name, exact: true }).click();
    await expect(pinFilter(page)).toHaveAttribute("aria-checked", "false");
    await expect(page.getByRole("option")).toHaveCount(total);
    await pinFilter(page).click();
    await expect(pinFilter(page)).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("option")).toHaveCount(filtered);
    states.push({ tab: name, ids: await shownIds(page) });
  }
  for (const name of ["All", "Text", "Images", "Links"]) {
    await page.getByRole("tab", { name, exact: true }).click();
    await expect(pinFilter(page)).toHaveAttribute("aria-checked", "true");
  }
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await pinFilter(page).click();
  await expect(page.getByRole("option")).toHaveCount(4);
  await page.getByRole("tab", { name: "Text", exact: true }).click();
  await expect(pinFilter(page)).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("option")).toHaveCount(2);
  expect(await calls(page, "clip_pin")).toEqual([]);
  expect(await calls(page, "flyout_set_pinned")).toEqual([]);
  await testInfo.attach("independent-filter-states.json", { body: JSON.stringify(states, null, 2), contentType: "application/json" });
  await page.screenshot({ path: testInfo.outputPath("pinned-text-filter.png"), omitBackground: true });
});

test("pinned-only combines with image search and pagination, then removes a newly unpinned item on refresh", async ({ page }) => {
  const clips = Array.from({ length: 120 }, (_, index) => ({
    id: index + 1, kind: "image", pinned: index < 60, preview: `Needle image ${index + 1}`,
    blobHash: hash, width: 160, height: 80, lastUsedAt: index + 1,
  }));
  clips.push({ id: 121, kind: "image", pinned: true, preview: "Other image", blobHash: hash, width: 160, height: 80, lastUsedAt: 121 });
  await openHistory(page, clips);
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await page.getByRole("combobox").fill("Needle");
  await pinFilter(page).click();
  await expect(page.getByRole("option")).toHaveCount(50);
  const list = page.getByRole("listbox");
  await list.hover();
  await page.mouse.wheel(0, 100_000);
  await expect(page.getByRole("option")).toHaveCount(60);
  await expect(list).toHaveAttribute("aria-busy", "false");
  expect(await shownIds(page)).toEqual(Array.from({ length: 60 }, (_, index) => `clip-${60 - index}`));
  const pages = (await calls(page, "clips_list")).map((call: any) => call.args.query)
    .filter((query: any) => query.tab === "image" && query.pinnedOnly && query.query === "Needle");
  expect(pages.filter((query: any) => query.offset > 0).map((query: any) => query.offset)).toEqual([50]);

  await page.locator("#clip-60").click();
  await page.keyboard.press("Control+p");
  await expect(page.locator("#clip-60")).toHaveCount(0);
  await expect(page.getByRole("option")).toHaveCount(59);
  await expect(pinFilter(page)).toHaveAttribute("aria-checked", "true");
  expect((await calls(page, "clips_list")).at(-1).args.query).toMatchObject({ tab: "image", query: "Needle", pinnedOnly: true });
  expect(await calls(page, "clip_pin")).toEqual([{ cmd: "clip_pin", args: { id: 60, pinned: false } }]);
});

test("an obsolete filtered response cannot replace newer rows or stay actionable while loading", async ({ page }) => {
  await openHistory(page);
  await page.evaluate(() => { (window as any).__mock.holdLists = true; });
  await pinFilter(page).click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingLists.length)).toBe(1);
  await expect(page.getByRole("option")).toHaveCount(0);
  await page.getByRole("combobox").focus();
  await page.keyboard.press("Enter");
  expect(await calls(page, "clip_paste")).toEqual([]);
  await pinFilter(page).click();
  // The unfiltered request waits for the running filtered one, whose late answer is ignored.
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    const row = (id: number, preview: string, pinned: boolean) => ({ id, preview, pinned, kind: "text", sourceExe: "Editor.exe", copyCount: 1, useCount: 0, byteSize: 10, createdAt: 1, lastUsedAt: 1, hasHtml: false });
    mock.pendingLists.find((request: any) => request.query.pinnedOnly).resolve([row(101, "Obsolete filtered result", true)]);
  });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingLists.length)).toBe(2);
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    const row = (id: number, preview: string, pinned: boolean) => ({ id, preview, pinned, kind: "text", sourceExe: "Editor.exe", copyCount: 1, useCount: 0, byteSize: 10, createdAt: 1, lastUsedAt: 1, hasHtml: false });
    mock.pendingLists.find((request: any) => !request.query.pinnedOnly).resolve([row(202, "Fresh unfiltered result", false)]);
  });
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.locator("#clip-202")).toBeVisible();
  await expect(page.locator("#clip-101")).toHaveCount(0);
  await expect(pinFilter(page)).toHaveAttribute("aria-checked", "false");
});

test("filtered load failures retry with the same tab, search and pin condition", async ({ page }) => {
  await openHistory(page);
  await page.getByRole("tab", { name: "Text", exact: true }).click();
  await page.getByRole("combobox").fill("Needle");
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-busy", "false");
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    let fail = true;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => {
      if (cmd === "clips_list" && args.query.pinnedOnly && fail) {
        fail = false;
        return Promise.reject(new Error("injected_pinned_filter_failure"));
      }
      return invoke(cmd, args);
    };
  });
  await pinFilter(page).click();
  await expect(page.getByRole("alert")).toContainText("injected_pinned_filter_failure");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(2);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect((await calls(page, "clips_list")).at(-1).args.query).toMatchObject({ tab: "text", query: "Needle", pinnedOnly: true });
});

test("bringing the window forward preserves filters and hiding/reopening resets every tab", async ({ page }) => {
  await openHistory(page);
  for (const name of ["All", "Text", "Images", "Links"]) {
    await page.getByRole("tab", { name, exact: true }).click();
    await pinFilter(page).click();
  }
  await page.getByRole("combobox").fill("Needle");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.evaluate(() => (window as any).__mock.emit("flyout://shown", { reset: false }));
  await expect(page.getByRole("combobox")).toHaveValue("Needle");
  await expect(page.getByRole("tab", { name: "Links", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(pinFilter(page)).toHaveAttribute("aria-checked", "true");
  await page.evaluate(() => (window as any).__mock.emit("flyout://shown", { reset: true }));
  await expect(page.getByRole("combobox")).toHaveValue("");
  await expect(page.getByRole("tab", { name: "All", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("option")).toHaveCount(10);
  for (const name of ["All", "Text", "Images", "Links"]) {
    await page.getByRole("tab", { name, exact: true }).click();
    await expect(pinFilter(page)).toHaveAttribute("aria-checked", "false");
  }
});

test("settings button opens Clipboard and switch keyboard activation does not paste or pin an item", async ({ page }) => {
  await openHistory(page);
  await expect(page.getByRole("button", { name: "Help", exact: true })).toHaveCount(0);
  await pinFilter(page).focus();
  await page.keyboard.press("Space");
  await expect(pinFilter(page)).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Enter");
  await expect(pinFilter(page)).toHaveAttribute("aria-checked", "false");
  await page.getByRole("button", { name: "Open settings", exact: true }).click();
  expect(await page.evaluate(() => localStorage.getItem("pn.settings.section"))).toBe("clipboard");
  expect(await calls(page, "open_panel")).toEqual([{ cmd: "open_panel", args: { panel: "settings" } }]);
  expect(await calls(page, "clip_paste")).toEqual([]);
  expect(await calls(page, "clip_pin")).toEqual([]);
  expect(await calls(page, "flyout_set_pinned")).toEqual([]);
  expect(await calls(page, "flyout_hide")).toEqual([]);
});

test("unpinning the selected filtered row refreshes the loaded page without scanning all remaining history", async ({ page }) => {
  const clips = Array.from({ length: 200 }, (_, index) => ({
    id: index + 1, kind: "text", pinned: true, preview: `Saved text ${index + 1}`, blobHash: null, width: 0, height: 0, lastUsedAt: index + 1,
  }));
  await openHistory(page, clips);
  await pinFilter(page).click();
  await expect(page.getByRole("option")).toHaveCount(50);
  const previous = (await calls(page, "clips_list")).length;
  await page.locator("#clip-198").click();
  await page.keyboard.press("Control+p");
  await expect(page.locator("#clip-198")).toHaveCount(0);
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-busy", "false");
  // The next pinned card takes over; the current card does not jump back to the first one.
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-activedescendant", "clip-197");
  await expect(page.getByRole("option")).toHaveCount(50);
  const refreshed = (await calls(page, "clips_list")).slice(previous);
  expect(refreshed).toHaveLength(1);
  expect(refreshed[0].args.query).toMatchObject({ pinnedOnly: true, offset: 0, limit: 51 });
});

test("icon tabs use real SVGs with accessible labels and live display changes preserve the active filter", async ({ page }, testInfo) => {
  await openHistory(page, fixtures, { clipboardTabDisplay: "icon" });
  const names = ["All", "Text", "Images", "Links"];
  for (const name of names) {
    const tab = page.getByRole("tab", { name, exact: true });
    await expect(tab).toHaveAttribute("title", name);
    await expect(tab).toHaveText("");
    await expect(tab.locator('svg[aria-hidden="true"]')).toHaveCount(1);
    expect(await tab.locator("svg").evaluate((svg) => svg.children.length)).toBeGreaterThan(0);
  }
  await page.getByRole("tab", { name: "All", exact: true }).focus();
  for (const name of ["Text", "Images", "Links", "All"]) {
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("tab", { name, exact: true })).toBeFocused();
  }
  await page.getByRole("tab", { name: "Images", exact: true }).click();
  await pinFilter(page).click();
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath("icon-tabs-pinned-images.png"), omitBackground: true });
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.settings.clipboardTabDisplay = "text";
    mock.emit("settings://changed", { ...mock.settings });
  });
  for (const name of names) await expect(page.getByRole("tab", { name, exact: true })).toHaveText(name);
  await expect(page.getByRole("tab", { name: "Images", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(pinFilter(page)).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("option")).toHaveCount(2);
  expect(await calls(page, "flyout_hide")).toEqual([]);
});

test("a delayed initial settings read cannot overwrite a newer icon display event", async ({ page }) => {
  await openApp(page, "flyout", { clips: fixtures, holdSettingsReads: true });
  // Initial consumers may share one in-flight settings request.
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSettingsReads.length)).toBeGreaterThan(0);
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.settings.clipboardTabDisplay = "icon";
    mock.emit("settings://changed", { ...mock.settings });
  });
  await expect(page.getByRole("tab").locator("svg")).toHaveCount(4);
  await page.evaluate(() => (window as any).__mock.releaseSettingsReads());
  await expect(page.getByRole("tab").locator("svg")).toHaveCount(4);
  await expect(page.getByRole("tab", { name: "All", exact: true })).toHaveText("");
});
