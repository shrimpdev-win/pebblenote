import { test, expect } from "@playwright/test";
import { openAdvancedSettings, openApp } from "./mock";

test("failed saves keep text/draft and reject a close ACK until retry", async ({ page }) => {
  await openApp(page, "note-1", { save: "fail" });
  await page.locator(".tiptap").fill("The newest unsaved text");
  await expect(page.getByRole("alert")).toContainText("Could not save");
  await expect(page.getByRole("alert")).toContainText("injected_disk_error");
  await page.getByTitle("Hide (you can reopen it from the library)").click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_flush_ack").at(-1)?.args.success)).toBe(false);
  expect(await page.evaluate(() => (window as any).__mock.hidden)).toBe(false);
  expect(await page.evaluate(() => localStorage.getItem("pn.note.draft.1"))).toContain("The newest unsaved text");
  await page.evaluate(() => { (window as any).__mock.save = "ok"; });
  await page.getByRole("button", { name: "Retry saving" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toBe("The newest unsaved text");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("pn.note.draft.1"))).toBe(null);
});

for (const fontSize of [13, 20]) test(`the smallest note at ${fontSize}px keeps Retry in reach under a long save error`, async ({ page }) => {
  await page.setViewportSize({ width: 200, height: 160 });
  await openApp(page, "note-1", { fontSize });
  // The mock is injected into the page, so its shape is only declared here.
  type Injected = Window & { __saveFails: boolean; __mock: { note: { contentText: string } }; __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } };
  await page.evaluate(() => {
    const target = window as unknown as Injected;
    const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
    target.__saveFails = true;
    target.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "note_save" && target.__saveFails) throw new Error(`database error: ${"the disk could not be written. ".repeat(8)}`);
      return invoke(cmd, args);
    };
  });
  await page.locator(".tiptap").fill("Unsaved words");
  await expect(page.getByRole("alert")).toContainText("Could not save");
  const retry = page.getByRole("button", { name: "Retry saving", exact: true });
  await expect(retry).toBeInViewport({ ratio: 1 });
  expect(await retry.evaluate((button) => {
    const box = button.getBoundingClientRect();
    return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button;
  })).toBe(true);
  await page.evaluate(() => {
    const target = window as unknown as Injected;
    target.__saveFails = false;
  });
  await retry.click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => {
    const target = window as unknown as Injected;
    return target.__mock.note.contentText;
  })).toBe("Unsaved words");
});

test("flush ACK waits for the actual pending save and timeout resumes editing", async ({ page }) => {
  await openApp(page, "note-1", { save: "hold" });
  await page.locator(".tiptap").fill("Delayed write");
  await page.evaluate(() => (window as any).__mock.emit("note://flush", { id: 1, request: 71 }));
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "false");
  expect(await page.evaluate(() => (window as any).__mock.calls.some((c: any) => c.cmd === "note_flush_ack"))).toBe(false);
  await page.evaluate(() => (window as any).__mock.emit("note://resume", { timeout: true }));
  await expect(page.getByRole("alert")).toContainText("Saving took too long, so closing was cancelled. Please try again.");
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
  await page.evaluate(() => (window as any).__mock.releaseSaves());
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toBe("Delayed write");
  expect(await page.evaluate(() => (window as any).__mock.calls.some((c: any) => c.cmd === "note_flush_ack"))).toBe(false);
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
});

test("an old rejected ACK cannot unlock a newer flush", async ({ page }) => {
  await openApp(page, "note-1");
  await page.evaluate(() => { (window as any).__mock.holdAcks = true; (window as any).__mock.emit("note://flush", { id: 1, request: 81 }); });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingAcks.length)).toBe(1);
  await page.evaluate(() => (window as any).__mock.emit("note://resume", { timeout: true }));
  await page.evaluate(() => { (window as any).__mock.save = "hold"; });
  await page.locator(".tiptap").fill("A newer revision");
  await page.evaluate(() => (window as any).__mock.emit("note://flush", { id: 1, request: 82 }));
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSaves.length)).toBe(1);
  await page.evaluate(() => { const m = (window as any).__mock; m.holdAcks = false; m.pendingAcks.shift().reject(new Error("stale_ack")); });
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "false");
  await page.evaluate(() => (window as any).__mock.releaseSaves());
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_flush_ack").at(-1)?.args.request)).toBe(82);
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "false");
  expect(await page.evaluate(() => (window as any).__mock.calls.some((c: any) => c.cmd === "note_flush_ack" && !c.args.success))).toBe(false);
});

test("a pending pasted image delays ACK and an upload failure requires retry", async ({ page }) => {
  await openApp(page, "note-1");
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jULsAAAAASUVORK5CYII=", "base64") }));
  const pasteImage = async () => page.locator(".tiptap").evaluate((el) => {
    const data = new DataTransfer(); data.items.add(new File([new Uint8Array([1, 2, 3])], "example.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.evaluate(() => { (window as any).__mock.upload = "hold"; });
  await pasteImage();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingUploads.length)).toBe(1);
  await page.evaluate(() => (window as any).__mock.emit("note://flush", { id: 1, request: 91 }));
  expect(await page.evaluate(() => (window as any).__mock.calls.some((c: any) => c.cmd === "note_flush_ack"))).toBe(false);
  await page.evaluate(() => { const m = (window as any).__mock; m.upload = "ok"; m.pendingUploads.splice(0).forEach((release: () => void) => release()); });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_flush_ack").at(-1)?.args.success)).toBe(true);
  await expect(page.locator(".tiptap img")).toHaveCount(1);
  expect(await page.evaluate(() => (window as any).__mock.note.doc)).toContain("blob.localhost");
  await page.evaluate(() => { const m = (window as any).__mock; m.emit("note://resume", {}); m.upload = "fail"; });
  await page.locator(".tiptap").press("Control+End");
  await pasteImage();
  await expect(page.getByRole("alert")).toContainText("example.png");
  await page.evaluate(() => (window as any).__mock.emit("note://flush", { id: 1, request: 92 }));
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_flush_ack").at(-1)?.args.success)).toBe(false);
  await page.evaluate(() => { (window as any).__mock.upload = "ok"; });
  await page.getByRole("button", { name: "Retry adding images", exact: true }).click();
  await expect(page.locator(".tiptap img")).toHaveCount(2);
});

test("an image pasted while uploading lands where it was pasted and keeps text selected meanwhile", async ({ page }) => {
  const doc = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "before KEEP" }] }] });
  await openApp(page, "note-1", { note: { doc, contentText: "before KEEP", contentMd: "before KEEP" } });
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jULsAAAAASUVORK5CYII=", "base64") }));
  const editor = page.locator(".tiptap");
  await expect(editor).toHaveText("before KEEP");
  await editor.click();
  await editor.press("Control+Home");
  await page.evaluate(() => { (window as any).__mock.upload = "hold"; });
  await editor.evaluate((el) => {
    const data = new DataTransfer(); data.items.add(new File([new Uint8Array([1, 2, 3])], "example.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingUploads.length)).toBe(1);
  // While the upload is pending the user selects the last word and types before it.
  await editor.press("Control+End");
  await editor.press("Control+Shift+ArrowLeft");
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("KEEP");
  await page.evaluate(() => { const m = (window as any).__mock; m.upload = "ok"; m.pendingUploads.splice(0).forEach((release: () => void) => release()); });
  await expect(editor.locator("img")).toHaveCount(1);
  await expect(editor).toHaveText("before KEEP");
  expect(await page.evaluate(() => getSelection()?.toString()), "the selection survives the insert").toBe("KEEP");
  await page.evaluate(() => (window as any).__mock.emit("note://flush", { id: 1, request: 93 }));
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_flush_ack").at(-1)?.args.success)).toBe(true);
  const saved = JSON.parse(await page.evaluate(() => (window as any).__mock.note.doc));
  const order = saved.content.map((node: any) => node.type === "image" ? "image" : (node.content ?? []).map((part: any) => part.text ?? "").join(""));
  expect(order, "image first, then the untouched sentence").toEqual(["image", "before KEEP"]);
});

test("a persisted unsaved draft restores even when an older DB write has a later commit time", async ({ page }) => {
  const draft = { version: 1, title: "Recovered title", doc: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Recovered body" }] }] }), text: "Recovered body", markdown: "Recovered body", blobs: [], at: 1000 };
  await openApp(page, "note-1", { draft, note: { updatedAt: 2000 } });
  await expect(page.locator(".tiptap")).toHaveText("Recovered body");
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Recovered title");
  await expect(page.getByRole("status")).toContainText("Recovered your unsaved draft");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.title)).toBe("Recovered title");
});

test("real DOM IME events do not paste; native Tab and keyboard menu remain usable", async ({ page }) => {
  await openApp(page, "flyout");
  const search = page.getByRole("combobox");
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229, bubbles: true });
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "clip_paste").length)).toBe(0);
  await search.press("Tab");
  await expect(page.getByRole("tab", { name: "All", exact: true })).toBeFocused();
  await search.focus();
  await search.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: /^Paste/ })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: /^Copy/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toBeFocused();
  await search.press("Control+p");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.some((c: any) => c.cmd === "clip_pin"))).toBe(true);
});

test("library never exposes active notes as trash while the filter changes", async ({ page }) => {
  await openApp(page, "library");
  await expect(page.getByRole("heading", { name: "Active note" })).toBeVisible();
  await page.getByRole("button", { name: /Trash/ }).click();
  await expect(page.getByRole("button", { name: /Delete permanently/ })).toHaveCount(0);
});

test("an empty library filter says why and leads back to all notes", async ({ page }) => {
  await openApp(page, "library");
  await page.getByRole("button", { name: "Hidden", exact: true }).click();
  await expect(page.getByText("No hidden notes.")).toBeVisible();
  await page.getByRole("button", { name: "Show all notes" }).click();
  await expect(page.getByRole("heading", { name: "Active note" })).toBeVisible();
  await expect(page.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-current", "page");
});

test("settings toggles have names; queue and backup errors remain visible at large zoom", async ({ page }, testInfo) => {
  await openApp(page, "settings", { fontSize: 20 });
  await expect(page.getByRole("switch", { name: /Start with Windows/ })).toBeVisible();
  await page.getByRole("switch", { name: /Start with Windows/ }).focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("switch", { name: /Start with Windows/ })).toBeChecked();
  await page.getByRole("button", { name: "Clipboard history", exact: true }).click();
  await expect(page.getByRole("switch", { name: /Clipboard history/ })).toBeVisible();
  await page.evaluate(() => { const m = (window as any).__mock; m.emit("capture://health", { ...m.health, workerRunning: false, failedCount: 9 }); });
  // The stopped worker is reported above the rows, without opening the diagnostics fold.
  await expect(page.getByRole("status")).toContainText("Capture processing has stopped");
  await openAdvancedSettings(page);
  await expect(page.getByText("Clipboard capture status", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Backup & data", exact: true }).click();
  await expect(page.getByText("Backup status", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Export…" }).click();
  await expect(page.getByText(/4 missing images skipped/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("settings-20px.png"), fullPage: true });
});

for (const fontSize of [11, 20]) {
  test(`a narrow note at ${fontSize}px keeps close/retry reachable over a background image`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 280 });
    await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="black"/><rect width="20" height="40" fill="white"/></svg>' }));
    await openApp(page, "note-1", { fontSize, theme: "pop", save: "fail", note: { color: "pink", bgHash: "a".repeat(64), bgTint: 20 } });
    await page.locator(".tiptap").fill("Visible over a background image");
    await expect(page.getByRole("alert")).toContainText("injected_disk_error");
    await page.getByTitle("Hide (you can reopen it from the library)").click();
    await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.some((c: any) => c.cmd === "note_flush_ack"))).toBe(true);
    await page.getByRole("button", { name: "Retry saving" }).focus();
    await expect(page.getByRole("button", { name: "Retry saving" })).toBeInViewport();
    const background = await page.locator(".tiptap").evaluate((el) => getComputedStyle(el.parentElement!).backgroundColor);
    expect(background).toBe("rgba(0, 0, 0, 0)");
    await page.screenshot({ path: testInfo.outputPath(`note-320px-${fontSize}px.png`), fullPage: true });
    await page.evaluate(() => { (window as any).__mock.save = "ok"; });
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toBe("Visible over a background image");
  });
}

test("a delayed old query cannot replace the newest flyout result", async ({ page }) => {
  await openApp(page, "flyout");
  await page.evaluate(() => { (window as any).__mock.holdLists = true; });
  await page.getByRole("combobox").fill("old");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingLists.length)).toBe(1);
  await page.getByRole("combobox").fill("new");
  const row = (id: number, preview: string) => ({ id, preview, kind: "text", blobHash: null, isCapture: false, originUrl: null, sourceExe: "Editor.exe", pinned: false, copyCount: 1, useCount: 0, byteSize: 10, createdAt: 1, lastUsedAt: 1, hasHtml: false });
  // The newer query waits for the running one; the old answer arrives first and is ignored.
  await page.evaluate((r) => (window as any).__mock.pendingLists[0].resolve([r]), row(11, "old result"));
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingLists.length)).toBe(2);
  expect(await page.evaluate(() => (window as any).__mock.pendingLists[1].query.query)).toBe("new");
  await page.evaluate((r) => (window as any).__mock.pendingLists[1].resolve([r]), row(22, "new result"));
  await expect(page.getByRole("option", { name: "new result" })).toBeVisible();
  await expect(page.getByRole("option", { name: "old result" })).toHaveCount(0);
});
