import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp } from "./mock";

const actionCommands = [
  "clip_save_file", "clip_copy", "clip_paste", "clip_paste_plain",
  "clip_paste_as_file", "clip_pin", "clip_to_note", "clip_delete", "flyout_hide",
];

async function openPinnedImageHistory(page: Page) {
  await page.setViewportSize({ width: 400, height: 600 });
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#36bd74"/></svg>',
  }));
  // Wrap only this test's native transport. Both possible init-script orders are
  // supported, without changing the shared mock or calling any native API.
  await page.addInitScript(() => {
    const target = window as any;
    const wrap = (internals: any) => {
      const invoke = internals.invoke.bind(internals);
      internals.invoke = async (cmd: string, args: any = {}) => {
        const result = await invoke(cmd, args);
        if (cmd === "flyout_pinned") return true;
        return result;
      };
      return internals;
    };
    let internals = target.__TAURI_INTERNALS__;
    if (internals) internals = wrap(internals);
    Object.defineProperty(target, "__TAURI_INTERNALS__", {
      configurable: true,
      get: () => internals,
      set: (value) => { internals = wrap(value); },
    });
  });
  await openApp(page, "flyout", { clips: [
    { id: 42, kind: "image", preview: "Selected screenshot", blobHash: "d".repeat(64), width: 200, height: 100 },
  ] });
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-activedescendant", "clip-42");
  await expect(page.getByRole("button", { name: "Turn off always on top", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("listbox").focus();
}

async function dispatchKey(page: Page, init: KeyboardEventInit) {
  // DOM modifier-contract coverage: this deliberately never invokes Windows
  // capture shortcuts or the operating system clipboard.
  return page.evaluate((init) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    document.activeElement!.dispatchEvent(event);
    return event.defaultPrevented;
  }, init);
}

async function actionState(page: Page) {
  return page.evaluate((commands) => ({
    hidden: (window as any).__mock.hidden,
    actions: (window as any).__mock.calls.filter((call: any) => commands.includes(call.cmd)),
  }), actionCommands);
}

for (const shortcut of [
  { name: "Meta+Shift+S", prevented: false, event: { key: "S", code: "KeyS", metaKey: true, shiftKey: true } },
  { name: "Ctrl+Shift+S", prevented: true, event: { key: "S", code: "KeyS", ctrlKey: true, shiftKey: true } },
  { name: "Ctrl+Alt+S", prevented: false, event: { key: "s", code: "KeyS", ctrlKey: true, altKey: true } },
]) {
  test(`DOM ${shortcut.name} does not save or hide the pinned image history`, async ({ page }, testInfo) => {
    await openPinnedImageHistory(page);
    const prevented = await dispatchKey(page, shortcut.event);
    const state = await actionState(page);
    await writeFile(testInfo.outputPath("modifier-contract.json"), JSON.stringify({
      shortcut: shortcut.name, event: shortcut.event, prevented, ...state,
      scope: "Real React keyboard handler; mocked native IPC and hide state; not an operating system capture test.",
    }, null, 2));
    await page.screenshot({ path: testInfo.outputPath("pinned-history.png") });
    expect.soft(state.actions).toEqual([]);
    expect.soft(state.hidden).toBe(false);
    // Ctrl+Shift+S still blocks the browser's Save Page default. Windows/Meta
    // capture and Alt combinations must remain available to the operating system.
    expect.soft(prevented).toBe(shortcut.prevented);
  });
}

test("exact Ctrl+S saves the selected image once", async ({ page }) => {
  await openPinnedImageHistory(page);
  expect(await dispatchKey(page, { key: "s", code: "KeyS", ctrlKey: true })).toBe(true);
  expect((await actionState(page)).actions).toEqual([{ cmd: "clip_save_file", args: { id: 42 } }]);
  expect((await actionState(page)).hidden).toBe(false);
});

test("extra modifiers do not trigger paste, preview, deletion or other clip actions", async ({ page }, testInfo) => {
  await openPinnedImageHistory(page);
  const combinations: KeyboardEventInit[] = [
    { key: "Enter", ctrlKey: true },
    { key: "Enter", ctrlKey: true, shiftKey: true },
    { key: "Enter", metaKey: true },
    { key: "Enter", altKey: true },
    { key: " ", ctrlKey: true },
    { key: " ", shiftKey: true },
    { key: " ", metaKey: true },
    { key: "Escape", ctrlKey: true },
    { key: "Escape", metaKey: true },
    { key: "Escape", altKey: true },
    { key: "Delete", ctrlKey: true },
    { key: "Delete", altKey: true },
    { key: "Delete", shiftKey: true },
    { key: "C", ctrlKey: true, shiftKey: true },
    { key: "P", ctrlKey: true, shiftKey: true },
    { key: "M", ctrlKey: true, shiftKey: true },
    { key: "s", metaKey: true },
  ];
  const evidence = [];
  for (const event of combinations) {
    const prevented = await dispatchKey(page, event);
    const state = await actionState(page);
    evidence.push({ event, prevented, ...state });
    expect(state, JSON.stringify(event)).toEqual({ hidden: false, actions: [] });
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  await writeFile(testInfo.outputPath("extra-modifiers.json"), JSON.stringify(evidence, null, 2));
});

test("exact Ctrl+C, Ctrl+P and Ctrl+M retain their selected-image actions", async ({ page }) => {
  await openPinnedImageHistory(page);
  for (const key of ["c", "p", "m"]) {
    await page.getByRole("listbox").focus();
    expect(await dispatchKey(page, { key, code: `Key${key.toUpperCase()}`, ctrlKey: true })).toBe(true);
    if (key === "p") await expect(page.locator("#clip-42").getByRole("button", { name: "Unpin (Ctrl+P)", exact: true, includeHidden: true })).toBeAttached();
  }
  expect(await actionState(page)).toEqual({
    hidden: false,
    actions: [
      { cmd: "clip_copy", args: { id: 42 } },
      { cmd: "clip_pin", args: { id: 42, pinned: true } },
      { cmd: "clip_to_note", args: { id: 42 } },
    ],
  });
});

test("PageDown, PageUp, End and Home move the current card; Home and End keep the search caret", async ({ page }) => {
  await page.setViewportSize({ width: 396, height: 616 });
  await openApp(page, "flyout", { clips: Array.from({ length: 30 }, (_, index) => ({ id: index + 1, preview: `Clip ${index + 1}` })) });
  const list = page.getByRole("listbox");
  const current = (id: string) => expect(list).toHaveAttribute("aria-activedescendant", id);
  await expect(page.getByRole("option")).toHaveCount(30);
  // One page ends on the first card that did not fit, scrolled into view.
  const firstBelow = await list.evaluate((element) => {
    const bottom = element.getBoundingClientRect().bottom;
    return [...element.querySelectorAll('[role="option"]')].find((card) => card.getBoundingClientRect().bottom > bottom)!.id;
  });
  await page.keyboard.press("PageDown");
  await current(firstBelow);
  await expect(page.locator(`#${firstBelow}`)).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("PageUp");
  await current("clip-1");
  await page.keyboard.press("End");
  await current("clip-30");
  // Scroll offsets are whole pixels, so the last card can miss a fraction of one.
  await expect(page.locator("#clip-30")).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press("Home");
  await current("clip-1");

  const search = page.getByRole("combobox");
  await search.fill("Clip");
  await expect(list).toHaveAttribute("aria-busy", "false");
  const caret = () => search.evaluate((input: HTMLInputElement) => input.selectionStart);
  await page.keyboard.press("Home");
  expect(await caret()).toBe(0);
  await page.keyboard.press("End");
  expect(await caret()).toBe(4);
  await current("clip-1");
});

test("Enter, Shift+Enter, Space preview and Escape retain their documented behavior", async ({ page }) => {
  await openPinnedImageHistory(page);
  expect(await dispatchKey(page, { key: "Enter", code: "Enter" })).toBe(true);
  expect(await dispatchKey(page, { key: "Enter", code: "Enter", shiftKey: true })).toBe(true);
  expect((await actionState(page)).actions).toEqual([
    { cmd: "clip_paste", args: { id: 42 } },
    { cmd: "clip_paste_plain", args: { id: 42 } },
  ]);
  expect(await dispatchKey(page, { key: " ", code: "Space" })).toBe(true);
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await dispatchKey(page, { key: "Escape", code: "Escape" })).toBe(true);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect((await actionState(page)).hidden).toBe(false);
  await page.getByRole("combobox").fill("Selected");
  expect(await dispatchKey(page, { key: "Escape", code: "Escape" })).toBe(true);
  await expect(page.getByRole("combobox")).toHaveValue("");
  expect((await actionState(page)).hidden).toBe(false);
  expect(await dispatchKey(page, { key: "Escape", code: "Escape" })).toBe(true);
  expect(await actionState(page)).toEqual({
    hidden: true,
    actions: [
      { cmd: "clip_paste", args: { id: 42 } },
      { cmd: "clip_paste_plain", args: { id: 42 } },
      { cmd: "flyout_hide", args: {} },
    ],
  });
});
