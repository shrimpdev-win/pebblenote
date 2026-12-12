import { test, expect } from "@playwright/test";
import { openApp } from "./mock";

const nativeDraft = {
  version: 1, title: "Native recovery title",
  doc: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Durable native recovery body" }] }] }),
  text: "Durable native recovery body", markdown: "Durable native recovery body", blobs: [], at: 1000,
};

test("native journal recovers when the renderer localStorage checkpoint is absent", async ({ page }) => {
  await openApp(page, "note-1", { nativeDraft, note: { updatedAt: 2000 } });
  await expect(page.locator(".tiptap")).toHaveText(nativeDraft.text);
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(nativeDraft.title);
  await expect(page.getByRole("status")).toContainText("Recovered your unsaved draft");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toBe(nativeDraft.text);
  expect(await page.evaluate(() => (window as any).__mock.nativeDraft)).toBe(null);
});

test("a stale localStorage remove lost on crash cannot replay an already committed draft", async ({ page }) => {
  await openApp(page, "note-1", { draft: nativeDraft, localAfter: nativeDraft.at, note: {
    title: "Current saved title", contentText: "Current saved body",
    doc: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Current saved body" }] }] }),
  } });
  await expect(page.locator(".tiptap")).toHaveText("Current saved body");
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Current saved title");
  expect(await page.evaluate(() => (window as any).__mock.calls.some((c: any) => c.cmd === "note_save" || c.cmd === "note_draft_put"))).toBe(false);
});

test("close waits for the newest coalesced native checkpoint before database save and ACK", async ({ page }) => {
  await openApp(page, "note-1", { checkpoint: "hold" });
  await page.locator(".tiptap").fill("Earlier checkpoint");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingDrafts.length)).toBe(1);
  await page.locator(".tiptap").fill("Newest checkpoint");
  await page.evaluate(() => (window as any).__mock.emit("note://flush", { id: 1, request: 401 }));
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "false");
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_save" || c.cmd === "note_flush_ack").length)).toBe(0);
  await page.evaluate(() => (window as any).__mock.releaseDrafts());
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_flush_ack").at(-1)?.args.success)).toBe(true);
  expect(await page.evaluate(() => (window as any).__mock.note.contentText)).toBe("Newest checkpoint");
  const checkpoints = await page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_draft_put").map((c: any) => ({ revision: c.args.revision, text: c.args.draft.text })));
  expect(checkpoints).toEqual([{ revision: 1, text: "Earlier checkpoint" }, { revision: 2, text: "Newest checkpoint" }]);
  await page.evaluate(() => (window as any).__mock.emit("note://resume", {}));
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_draft_put").length)).toBe(2);
});

test("a native journal write failure still saves through the flagged path and the note can close (PRD-0.2 A-03)", async ({ page }) => {
  await openApp(page, "note-1", { checkpoint: "fail" });
  await page.locator(".tiptap").fill("Keep this after journal failure");
  // The database save goes ahead, marked so the backend sets the older journal record aside.
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toBe("Keep this after journal failure");
  const saves = await page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_save").map((c: any) => c.args));
  expect(saves.at(-1)).toMatchObject({ checkpointFailed: true });
  expect(typeof saves.at(-1).session).toBe("string");
  await page.getByTitle("Hide (you can reopen it from the library)").click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "note_flush_ack").at(-1)?.args.success)).toBe(true);
});

test("unreadable native journal keeps the editor protected until recovery can be retried", async ({ page }) => {
  await openApp(page, "note-1", { nativeDraft, draftRead: "fail" });
  await expect(page.getByRole("alert")).toContainText("injected_draft_read_error");
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "false");
  await expect(page.getByRole("textbox", { name: "Title", exact: true })).toBeDisabled();
  expect(await page.evaluate(() => (window as any).__mock.calls.some((c: any) => c.cmd === "note_draft_put" || c.cmd === "note_save"))).toBe(false);
  await page.evaluate(() => { (window as any).__mock.draftRead = "ok"; });
  await page.getByRole("button", { name: "Retry saving" }).click();
  await expect(page.locator(".tiptap")).toHaveText(nativeDraft.text);
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.title)).toBe(nativeDraft.title);
});
