import { expect, test, type Page } from "@playwright/test";
import { openApp, patchNote } from "./mock";

const generation = "9007199254740993";
const surfaces = (page: Page) => page.evaluate(() => (window as any).__mock.surfaces);
const lastSurface = (page: Page) => page.evaluate(() => (window as any).__mock.surfaces.at(-1));
const cssRgb = (rgb: number[]) => `rgb(${rgb.join(", ")})`;

// Colour and transparency are chosen in the note's settings popup, another window; the note
// window learns of them from `note://changed`.
const chooseColor = (page: Page, color: string) => patchNote(page, { color: color.toLowerCase() });

async function changeTheme(page: Page, theme: string) {
  await page.evaluate((theme) => {
    const mock = (window as any).__mock;
    mock.settings.theme = theme;
    mock.emit("settings://changed", { ...mock.settings });
  }, theme);
}

for (const scenario of [
  { first: "note", theme: "paper", color: "blue", rgb: [195, 227, 255] },
  { first: "theme", theme: "pop", color: "pink", rgb: [255, 122, 184] },
]) {
  test(`native note surface waits for both loaded data and theme when ${scenario.first} arrives first`, async ({ page }, testInfo) => {
    const title = `Stored ${scenario.color} note`;
    await openApp(page, "note-1", {
      generation, theme: scenario.theme, holdNoteReads: true, holdSettingsReads: true,
      note: { title, color: scenario.color, bgTransparent: false },
    });
    await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingNoteReads.length)).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSettingsReads.length)).toBeGreaterThan(0);
    expect(await surfaces(page)).toEqual([]);
    if (scenario.first === "note") {
      await page.evaluate(() => (window as any).__mock.releaseNoteReads());
      await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(title);
      await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
      expect(await surfaces(page)).toEqual([]);
      await page.evaluate(() => (window as any).__mock.releaseSettingsReads());
    } else {
      await page.evaluate(() => (window as any).__mock.releaseSettingsReads());
      await expect(page.locator("html")).toHaveAttribute("data-skin", scenario.theme);
      await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "false");
      expect(await surfaces(page)).toEqual([]);
      await page.evaluate(() => (window as any).__mock.releaseNoteReads());
    }
    await expect.poll(() => surfaces(page)).toHaveLength(1);
    expect((await surfaces(page))[0]).toMatchObject({
      args: { generation, color: scenario.rgb }, background: cssRgb(scenario.rgb),
      title, skin: scenario.theme, editable: "true", alert: null,
    });
    await page.screenshot({ path: testInfo.outputPath(`ready-${scenario.color}.png`) });
  });
}

for (const transparent of [false, true]) {
  test(`first native surface is ${transparent ? "transparent only when the note requests it" : "opaque despite transparent defaults"}`, async ({ page }) => {
    await openApp(page, "note-1", {
      generation, theme: "neon", settings: { defaultNoteTransparent: !transparent },
      note: { color: "green", bgTransparent: transparent },
    });
    await expect.poll(() => surfaces(page)).toHaveLength(1);
    expect((await surfaces(page))[0]).toMatchObject({
      args: { generation, color: transparent ? null : [16, 32, 26] },
      background: transparent ? "rgba(0, 0, 0, 0)" : "rgb(16, 32, 26)",
      skin: "neon",
    });
  });
}

test("native surface follows later note color, theme, and transparency changes", async ({ page }) => {
  await openApp(page, "note-1", { generation, note: { color: "blue" } });
  await expect.poll(() => lastSurface(page)).toMatchObject({ args: { color: [227, 239, 255] } });
  await chooseColor(page, "Pink");
  await expect.poll(() => lastSurface(page)).toMatchObject({
    args: { generation, color: [255, 228, 240] }, background: "rgb(255, 228, 240)",
  });
  await changeTheme(page, "pop");
  await expect.poll(() => lastSurface(page)).toMatchObject({
    args: { color: [255, 122, 184] }, background: "rgb(255, 122, 184)", skin: "pop",
  });
  await patchNote(page, { bgTransparent: true });
  await expect.poll(() => lastSurface(page)).toMatchObject({ args: { color: null }, background: "rgba(0, 0, 0, 0)" });
  await patchNote(page, { bgTransparent: false });
  await expect.poll(() => lastSurface(page)).toMatchObject({
    args: { color: [255, 122, 184] }, background: "rgb(255, 122, 184)",
  });
  expect((await surfaces(page)).map((surface: any) => surface.args.color)).toEqual([
    [227, 239, 255], [255, 228, 240], [255, 122, 184], null, [255, 122, 184],
  ]);
});

test("draft-read failure reveals an opaque error surface after theme readiness", async ({ page }) => {
  await openApp(page, "note-1", {
    generation, theme: "paper", draftRead: "fail", holdSettingsReads: true,
    note: { bgTransparent: true },
  });
  await expect(page.getByRole("alert")).toContainText("injected_draft_read_error");
  expect(await surfaces(page)).toEqual([]);
  await page.evaluate(() => (window as any).__mock.releaseSettingsReads());
  await expect.poll(() => lastSurface(page)).toMatchObject({
    args: { generation, color: [253, 235, 139] }, background: "rgb(253, 235, 139)",
    skin: "paper", editable: "false",
  });
  expect((await lastSurface(page)).alert).toContain("injected_draft_read_error");
});

test("a malformed draft after loading a transparent note stays opaque until successful retry", async ({ page }) => {
  await openApp(page, "note-1", {
    generation, waitForNoteReady: false, nativeDraft: { version: 1 },
    note: { color: "blue", bgTransparent: true },
  });
  await expect(page.getByRole("alert")).toContainText("invalid_native_draft");
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "false");
  await expect(page.locator("[data-note-surface]")).toHaveCSS("background-color", "rgb(227, 239, 255)");
  await expect.poll(() => surfaces(page)).toHaveLength(1);
  expect((await surfaces(page))[0]).toMatchObject({
    args: { generation, color: [227, 239, 255] }, background: "rgb(227, 239, 255)", editable: "false",
  });
  expect((await lastSurface(page)).alert).toContain("invalid_native_draft");
  expect(await page.evaluate(() => (window as any).__mock.note.bgTransparent)).toBe(true);
  await page.evaluate(() => { (window as any).__mock.nativeDraft = null; });
  await page.getByRole("button", { name: "Retry saving", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
  await expect.poll(() => lastSurface(page)).toMatchObject({
    args: { generation, color: null }, background: "rgba(0, 0, 0, 0)", editable: "true",
  });
  expect((await surfaces(page)).map((surface: any) => surface.args.color)).toEqual([[227, 239, 255], null]);
  expect(await page.evaluate(() => (window as any).__mock.calls.some((call: any) => call.cmd === "note_patch"))).toBe(false);
});

test("transient native surface failures recover automatically without a user change", async ({ page }) => {
  await openApp(page, "note-1", {
    generation, failSurfaceTimes: 2, theme: "paper", note: { color: "blue" },
  });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.appliedSurfaces)).toEqual([
    { generation, color: [195, 227, 255] },
  ]);
  expect((await surfaces(page)).map((surface: any) => surface.args)).toEqual([
    { generation, color: [195, 227, 255] },
    { generation, color: [195, 227, 255] },
    { generation, color: [195, 227, 255] },
  ]);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((call: any) =>
    call.cmd === "note_patch" || call.cmd === "settings_update",
  ))).toEqual([]);
});

test("an ordinary save failure leaves an already loaded transparent note transparent", async ({ page }) => {
  await openApp(page, "note-1", { generation, save: "fail", note: { bgTransparent: true } });
  await expect.poll(() => surfaces(page)).toHaveLength(1);
  await page.locator(".tiptap").fill("Keep this unsaved text visible");
  await expect(page.getByRole("alert")).toContainText("injected_disk_error");
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
  await expect(page.locator("[data-note-surface]")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect((await surfaces(page)).map((surface: any) => surface.args.color)).toEqual([null]);
});

test("a held native surface update serializes later changes and applies only the latest queued color", async ({ page }) => {
  await openApp(page, "note-1", { generation, holdSurface: true, note: { color: "blue" } });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSurfaces.length)).toBe(1);
  await chooseColor(page, "Pink");
  await expect(page.locator("[data-note-surface]")).toHaveCSS("background-color", "rgb(255, 228, 240)");
  await chooseColor(page, "Purple");
  await expect(page.locator("[data-note-surface]")).toHaveCSS("background-color", "rgb(239, 230, 255)");
  expect((await surfaces(page)).map((surface: any) => surface.args.color)).toEqual([[227, 239, 255]]);
  expect(await page.evaluate(() => (window as any).__mock.appliedSurfaces)).toEqual([]);
  await page.evaluate(() => (window as any).__mock.releaseSurfaces());
  await expect.poll(() => page.evaluate(() => (window as any).__mock.appliedSurfaces)).toEqual([
    { generation, color: [227, 239, 255] }, { generation, color: [239, 230, 255] },
  ]);
  expect((await surfaces(page)).map((surface: any) => surface.args.color)).toEqual([
    [227, 239, 255], [239, 230, 255],
  ]);
  expect(await lastSurface(page)).toMatchObject({ background: "rgb(239, 230, 255)" });
});

test("transient native surface failures beyond 3 attempts recover via backoff without stranding the note", async ({ page }) => {
  await page.clock.install();
  await openApp(page, "note-1", {
    generation, failSurfaceTimes: 5, holdSettingsReads: true, theme: "paper", note: { color: "blue" },
  });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSettingsReads.length)).toBeGreaterThan(0);
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.evaluate(() => (window as any).__mock.releaseSettingsReads());
  await expect.poll(() => surfaces(page)).toHaveLength(1);
  expect(await page.evaluate(() => (window as any).__mock.appliedSurfaces)).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);

  for (const [index, delay] of [100, 250, 500, 1000, 1500].entries()) {
    await page.clock.runFor(delay);
    await expect.poll(() => surfaces(page)).toHaveLength(index + 2);
  }
  await expect.poll(() => page.evaluate(() => (window as any).__mock.appliedSurfaces)).toEqual([
    { generation, color: [195, 227, 255] },
  ]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("persistent native surface failures show recovery UI after all retries and recover on Retry", async ({ page }) => {
  await page.clock.install();
  await openApp(page, "note-1", {
    generation, failSurfaceTimes: 20, holdSettingsReads: true, theme: "paper", note: { color: "blue" },
  });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSettingsReads.length)).toBeGreaterThan(0);
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.evaluate(() => (window as any).__mock.releaseSettingsReads());
  await expect.poll(() => surfaces(page)).toHaveLength(1);

  for (const [index, delay] of [100, 250, 500, 1000, 1500, 2000, 3000].entries()) {
    await page.clock.runFor(delay);
    await expect.poll(() => surfaces(page)).toHaveLength(index + 2);
  }
  expect(await page.evaluate(() => (window as any).__mock.appliedSurfaces)).toEqual([]);
  await expect(page.getByRole("alert")).toContainText("injected_surface_error");
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();

  await page.evaluate(() => { (window as any).__mock.failSurfaceTimes = 0; });
  await retry.click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.appliedSurfaces)).toEqual([
    { generation, color: [195, 227, 255] },
  ]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("appearance changes mid-backoff cancel stale surface retries and apply the latest color immediately", async ({ page }) => {
  await page.clock.install();
  await openApp(page, "note-1", {
    generation, failSurfaceTimes: 1, holdSettingsReads: true, note: { color: "blue" },
  });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSettingsReads.length)).toBeGreaterThan(0);
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.evaluate(() => (window as any).__mock.releaseSettingsReads());
  await expect.poll(() => surfaces(page)).toHaveLength(1);
  expect(await page.evaluate(() => (window as any).__mock.appliedSurfaces)).toEqual([]);

  await chooseColor(page, "Pink");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.appliedSurfaces)).toEqual([
    { generation, color: [255, 228, 240] },
  ]);
  await page.clock.runFor(2000);
  expect((await surfaces(page)).map((surface: any) => surface.args.color)).toEqual([
    [227, 239, 255], [255, 228, 240],
  ]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("transient boot IPC failures for note, draft, settings, and flush listener recover automatically", async ({ page }) => {
  await openApp(page, "note-1", {
    generation,
    theme: "paper",
    note: { title: "Boot restored note", color: "blue" },
    failNoteGetTimes: 3,
    failDraftGetTimes: 3,
    failSettingsGetTimes: 3,
    failListenEvents: { "note://flush": 3 },
  });
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Boot restored note");
  await expect(page.locator("html")).toHaveAttribute("data-skin", "paper");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.appliedSurfaces)).toEqual([
    { generation, color: [195, 227, 255] },
  ]);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.evaluate(() => (window as any).__mock.emit("note://flush", { id: 1, request: 99 }));
  await expect.poll(() => page.evaluate(() =>
    (window as any).__mock.calls.filter((call: any) => call.cmd === "note_flush_ack").map((call: any) => call.args),
  )).toEqual([{ id: 1, request: 99, success: true }]);
});
