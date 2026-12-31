import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

/** Only the native visibility/IPC boundary is mocked; DOM visibility stays visible. */
async function nativeVisibility(page: Page, visible: boolean, holdRead = false) {
  await page.addInitScript(({ visible, holdRead }) => {
    const target = window as any;
    const state = target.__visibility = { visible, holdRead, pending: [] as (() => void)[],
      holdStats: false, stats: [] as (() => void)[] };
    const wrap = (internals: any) => {
      const invoke = internals.invoke.bind(internals);
      internals.invoke = async (cmd: string, args: any) => {
        const result = await invoke(cmd, args);
        if (cmd === "plugin:window|is_visible") {
          const snapshot = state.visible;
          if (state.holdRead) await new Promise<void>((resolve) => state.pending.push(resolve));
          return snapshot;
        }
        if (cmd === "clips_stats" && state.holdStats) {
          await new Promise<void>((resolve) => state.stats.push(resolve));
          return { ...result, total: 999 };
        }
        return result;
      };
      return internals;
    };
    let internals = target.__TAURI_INTERNALS__;
    if (internals) internals = wrap(internals);
    Object.defineProperty(target, "__TAURI_INTERNALS__", { configurable: true,
      get: () => internals, set: (value) => { internals = wrap(value); } });
  }, { visible, holdRead });
}
const calls = (page: Page, cmd: string) => page.evaluate(
  (cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd), cmd,
);
async function emitVisibility(page: Page, visible: boolean, reset = true) {
  await page.evaluate(({ visible, reset }) => {
    const target = window as any;
    target.__visibility.visible = visible;
    target.__mock.hidden = !visible;
    target.__mock.emit(visible ? "flyout://shown" : "flyout://hidden", visible ? { reset } : null);
  }, { visible, reset });
}

test("the banner says recording stopped while the capture worker is down, and goes when it is back", async ({ page }) => {
  await openApp(page, "flyout");
  await expect.poll(() => calls(page, "capture_health")).toHaveLength(1);
  const banner = page.getByRole("status").filter({ hasText: "Recording has stopped" });
  await expect(banner).toHaveCount(0);
  const health = (workerRunning: boolean) => page.evaluate((workerRunning) => {
    const mock = (window as any).__mock;
    mock.emit("capture://health", { ...mock.health, workerRunning });
  }, workerRunning);
  await health(false);
  await expect(banner).toBeVisible();
  await health(true);
  await expect(banner).toHaveCount(0);
});

test("native-hidden startup defers list/count queries despite a visible DOM and clipboard changes", async ({ page }) => {
  await nativeVisibility(page, false);
  await openApp(page, "flyout");
  await expect.poll(() => calls(page, "plugin:window|is_visible")).not.toHaveLength(0);
  expect(await page.evaluate(() => document.hidden)).toBe(false);
  await page.clock.install();
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    for (let i = 0; i < 12; i++) mock.emit("clip://added", { id: i });
    mock.emit("clip://updated", { id: 1 }); mock.emit("clip://removed", { ids: [1] });
    mock.emit("capture://paused", { paused: true });
  });
  await page.clock.runFor(500);
  expect(await calls(page, "clips_list")).toHaveLength(0);
  expect(await calls(page, "clips_stats")).toHaveLength(0);
  await emitVisibility(page, true);
  await expect(page.getByRole("option")).toHaveCount(2);
  expect(await calls(page, "clips_list")).toHaveLength(1);
  expect(await calls(page, "clips_stats")).toHaveLength(1);
});

for (const initialVisible of [false, true]) {
test(`a late initial native visibility ${initialVisible} cannot overwrite the newer lifecycle event`, async ({ page }) => {
  await nativeVisibility(page, initialVisible, true);
  await openApp(page, "flyout");
  await expect.poll(() => page.evaluate(() => (window as any).__visibility.pending.length)).toBeGreaterThan(0);
  await emitVisibility(page, !initialVisible);
  await page.evaluate(() => {
    const state = (window as any).__visibility;
    state.holdRead = false; state.pending.splice(0).forEach((resolve: () => void) => resolve());
  });
  if (!initialVisible) {
    await expect(page.getByRole("option")).toHaveCount(2);
    expect(await calls(page, "clips_list")).toHaveLength(1);
  } else {
    await page.clock.install(); await page.clock.runFor(200);
    expect(await calls(page, "clips_list")).toHaveLength(0);
    expect(await calls(page, "clips_stats")).toHaveLength(0);
  }
});
}

test("hide cancels queued refreshes and reopen fetches once using the reset search policy", async ({ page }) => {
  await nativeVisibility(page, true);
  await openApp(page, "flyout", { clips: [{ id: 1, preview: "First clip" }, { id: 2, preview: "Second clip" }] });
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.getByRole("combobox").fill("Second");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.clock.install();
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.calls.length = 0;
    mock.emit("clip://added", { id: 3 });
  });
  await emitVisibility(page, false);
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    for (let i = 0; i < 30; i++) mock.emit("clip://updated", { id: i });
  });
  await page.clock.runFor(500);
  expect(await calls(page, "clips_list")).toHaveLength(0);
  expect(await calls(page, "clips_stats")).toHaveLength(0);
  await emitVisibility(page, true);
  await expect(page.getByRole("combobox")).toHaveValue("");
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.clock.runFor(300);
  const queries = await calls(page, "clips_list");
  expect(queries).toHaveLength(1);
  expect(queries[0].args.query).toMatchObject({ query: "", tab: "all", pinnedOnly: false });
  expect(await calls(page, "clips_stats")).toHaveLength(1);
});

test("bringing an open window forward retains its query, selection and cached rows", async ({ page }) => {
  await nativeVisibility(page, true);
  await openApp(page, "flyout", { clips: [{ id: 1, preview: "First clip" }, { id: 2, preview: "Second clip" }] });
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.getByRole("combobox").fill("Second");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.evaluate(() => { (window as any).__mock.calls.length = 0; });
  const selected = page.getByRole("option", { selected: true });
  const selectedId = await selected.getAttribute("id");
  const selectedLabel = await selected.getAttribute("aria-label");
  await emitVisibility(page, true, false);
  await expect(page.getByRole("combobox")).toHaveValue("Second");
  await expect(selected).toHaveAttribute("id", selectedId!);
  await expect(selected).toHaveAttribute("aria-label", selectedLabel!);
  expect(await calls(page, "clips_list")).toHaveLength(0);
  expect(await calls(page, "clips_stats")).toHaveLength(0);
});

test("responses from before hiding cannot replace the freshly reopened list or count", async ({ page }) => {
  await nativeVisibility(page, true);
  await openApp(page, "flyout");
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.evaluate(() => {
    const target = window as any;
    target.__mock.holdLists = true; target.__visibility.holdStats = true;
    target.__mock.emit("clip://updated", { id: 1 });
  });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingLists.length)).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as any).__visibility.stats.length)).toBe(1);
  await emitVisibility(page, false);
  await page.evaluate(() => { (window as any).__mock.holdLists = false; (window as any).__visibility.holdStats = false; });
  await emitVisibility(page, true);
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.evaluate(() => {
    const target = window as any;
    target.__mock.pendingLists.splice(0).forEach((entry: any) => entry.resolve([]));
    target.__visibility.stats.splice(0).forEach((resolve: () => void) => resolve());
  });
  await expect(page.getByRole("option")).toHaveCount(2);
  await expect(page.getByText(/999/)).toHaveCount(0);
});
