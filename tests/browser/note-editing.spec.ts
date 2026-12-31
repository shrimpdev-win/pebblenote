import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp, patchNote } from "./mock";

async function observeEditor(page: Page) {
  await page.locator(".tiptap").focus();
  await page.locator(".tiptap").press("Control+End");
  await page.evaluate(() => {
    const editor = document.querySelector<HTMLElement>(".tiptap")!;
    const probe = (window as any).__editingProbe = { editor, editableChanges: [] as string[], replacements: 0 };
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes" && record.target === editor) {
          probe.editableChanges.push(editor.getAttribute("contenteditable"));
        }
        for (const removed of record.removedNodes) {
          if (removed === editor || removed.contains(editor)) probe.replacements++;
        }
      }
    });
    observer.observe(document.getElementById("root")!, {
      attributes: true, attributeFilter: ["contenteditable"], childList: true, subtree: true,
    });
  });
}

async function sampleEditor(page: Page, phase: string) {
  return page.evaluate((phase) => {
    const probe = (window as any).__editingProbe;
    const editor = document.querySelector<HTMLElement>(".tiptap")!;
    const body = editor.parentElement!;
    const bounds = (element: Element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    };
    const selection = window.getSelection();
    const calls = (window as any).__mock.calls;
    return {
      phase, sameEditor: probe.editor === editor, editorRect: bounds(editor), bodyRect: bounds(body),
      scrollTop: body.scrollTop, focused: document.activeElement === editor,
      editable: editor.getAttribute("contenteditable"), editableChanges: [...probe.editableChanges],
      replacements: probe.replacements, text: editor.textContent,
      selection: {
        inside: !!selection?.anchorNode && editor.contains(selection.anchorNode),
        anchorOffset: selection?.anchorOffset, focusOffset: selection?.focusOffset,
        collapsed: selection?.isCollapsed, text: selection?.anchorNode?.textContent,
      },
      statuses: [...document.querySelectorAll('[role="status"]')].map((node) => node.textContent),
      busy: document.querySelector("[data-note-surface]")?.getAttribute("aria-busy"),
      ipc: Object.fromEntries(["note_get", "note_draft_get", "note_draft_put", "note_save", "note_surface_ready"]
        .map((cmd) => [cmd, calls.filter((call: any) => call.cmd === cmd).length])),
    };
  }, phase);
}

test("slow single keys and a fast burst preserve editor geometry, caret, and focus through recovery and autosave", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 420, height: 360 });
  await openApp(page, "note-1", { checkpoint: "hold", save: "hold", emitNoteSaveEvents: true });
  await observeEditor(page);
  const samples = [await sampleEditor(page, "initial")];
  let expected = "";
  for (const input of ["a", "b", "cdefgh"]) {
    await page.evaluate(() => { const mock = (window as any).__mock; mock.checkpoint = "hold"; mock.save = "hold"; });
    await page.locator(".tiptap").pressSequentially(input, { delay: input.length > 1 ? 20 : 0 });
    expected += input;
    await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingDrafts.length)).toBe(1);
    samples.push(await sampleEditor(page, `checkpoint:${expected}`));
    await page.evaluate(() => (window as any).__mock.releaseDrafts());
    await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSaves.length)).toBe(1);
    samples.push(await sampleEditor(page, `autosave:${expected}`));
    await page.evaluate(() => (window as any).__mock.releaseSaves());
    await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toBe(expected);
    await expect(page.getByRole("status")).toHaveCount(0);
    samples.push(await sampleEditor(page, `committed:${expected}`));
  }
  const evidence = JSON.stringify(samples, null, 2);
  await writeFile(testInfo.outputPath("typing-observations.json"), evidence);
  await testInfo.attach("typing-observations.json", { body: evidence, contentType: "application/json" });
  await page.screenshot({ path: testInfo.outputPath("typed-note.png") });
  const initial = samples[0];
  for (const sample of samples.slice(1)) {
    expect.soft(sample.sameEditor, sample.phase).toBe(true);
    expect.soft(sample.replacements, sample.phase).toBe(0);
    expect.soft(sample.editableChanges, sample.phase).toEqual([]);
    expect.soft(sample.editable, sample.phase).toBe("true");
    expect.soft(sample.focused, sample.phase).toBe(true);
    expect.soft(sample.statuses, sample.phase).toEqual([]);
    expect.soft(sample.busy, sample.phase).toBe("false");
    expect.soft(sample.bodyRect, sample.phase).toEqual(initial.bodyRect);
    expect.soft(sample.editorRect, sample.phase).toEqual(initial.editorRect);
    expect.soft(sample.scrollTop, sample.phase).toBe(initial.scrollTop);
    expect.soft(sample.selection, sample.phase).toMatchObject({
      inside: true, collapsed: true, anchorOffset: sample.text!.length, focusOffset: sample.text!.length,
    });
    expect.soft(sample.ipc.note_draft_get, sample.phase).toBe(initial.ipc.note_draft_get);
    expect.soft(sample.ipc.note_surface_ready, sample.phase).toBe(initial.ipc.note_surface_ready);
  }
  expect(samples.at(-1)!.ipc.note_get).toBeGreaterThan(initial.ipc.note_get);
  expect(samples.at(-1)!.ipc.note_save).toBe(3);
  expect(samples.at(-1)!.text).toBe("abcdefgh");
});

test("editing a recovered long note preserves the scrolled caret and recovery notice during autosave", async ({ page }, testInfo) => {
  const lines = Array.from({ length: 35 }, (_, index) => `Recovered line ${index + 1}`);
  const text = lines.join("\n");
  const doc = JSON.stringify({
    type: "doc", content: lines.map((line) => ({ type: "paragraph", content: [{ type: "text", text: line }] })),
  });
  const nativeDraft = { version: 1, title: "Recovered note", doc, text, markdown: lines.join("\n\n"), blobs: [], at: 1000 };
  await page.setViewportSize({ width: 420, height: 280 });
  await openApp(page, "note-1", { nativeDraft, emitNoteSaveEvents: true });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toBe(text);
  await expect(page.getByRole("status")).toContainText("Recovered your unsaved draft");
  await observeEditor(page);
  // Start with the last line fully in view; typing may legitimately scroll an
  // initially clipped caret into view, independently of persistence feedback.
  await page.locator(".tiptap").evaluate((editor) => {
    const body = editor.parentElement!;
    body.scrollTop = body.scrollHeight;
  });
  await expect.poll(() => page.locator(".tiptap").evaluate((editor) => editor.parentElement!.scrollTop)).toBeGreaterThan(0);
  const samples = [await sampleEditor(page, "scrolled-recovery")];
  await page.evaluate(() => { const mock = (window as any).__mock; mock.checkpoint = "hold"; mock.save = "hold"; });
  await page.locator(".tiptap").pressSequentially("xy", { delay: 30 });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingDrafts.length)).toBe(1);
  samples.push(await sampleEditor(page, "checkpoint"));
  await page.evaluate(() => (window as any).__mock.releaseDrafts());
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSaves.length)).toBe(1);
  samples.push(await sampleEditor(page, "autosave"));
  await page.evaluate(() => (window as any).__mock.releaseSaves());
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toBe(`${text}xy`);
  samples.push(await sampleEditor(page, "committed"));
  const evidence = JSON.stringify(samples, null, 2);
  await writeFile(testInfo.outputPath("recovered-scrolling-observations.json"), evidence);
  await testInfo.attach("recovered-scrolling-observations.json", { body: evidence, contentType: "application/json" });
  const initial = samples[0];
  for (const sample of samples.slice(1)) {
    expect.soft(sample.sameEditor, sample.phase).toBe(true);
    expect.soft(sample.replacements, sample.phase).toBe(0);
    expect.soft(sample.editableChanges, sample.phase).toEqual([]);
    expect.soft(sample.editable, sample.phase).toBe("true");
    expect.soft(sample.focused, sample.phase).toBe(true);
    expect.soft(sample.bodyRect, sample.phase).toEqual(initial.bodyRect);
    expect.soft(sample.editorRect, sample.phase).toEqual(initial.editorRect);
    expect.soft(sample.scrollTop, sample.phase).toBe(initial.scrollTop);
    expect.soft(sample.statuses, sample.phase).toEqual(initial.statuses);
    expect.soft(sample.busy, sample.phase).toBe("false");
    expect.soft(sample.selection, sample.phase).toMatchObject({
      inside: true, collapsed: true, anchorOffset: lines.at(-1)!.length + 2, focusOffset: lines.at(-1)!.length + 2,
    });
    expect.soft(sample.ipc.note_draft_get, sample.phase).toBe(initial.ipc.note_draft_get);
    expect.soft(sample.ipc.note_surface_ready, sample.phase).toBe(initial.ipc.note_surface_ready);
  }
});

const storedDoc = (text: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const storedNote = { title: "Old title", doc: storedDoc("Stored body"), contentText: "Stored body", contentMd: "Stored body" };
const titleField = (page: Page) => page.getByRole("textbox", { name: "Title", exact: true });
const stored = (page: Page) => page.evaluate(() => { const { title, contentText } = (window as any).__mock.note; return { title, contentText }; });
const callCount = (page: Page, cmd: string) => page.evaluate((cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd).length, cmd);

test("undo right after opening a note leaves its stored body alone", async ({ page }) => {
  await openApp(page, "note-1", { note: storedNote });
  const editor = page.locator(".tiptap");
  await expect(editor).toHaveText("Stored body");
  await editor.click();
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(900);
  await expect(editor).toHaveText("Stored body");
  expect(await callCount(page, "note_save")).toBe(0);

  // The user's own typing can still be undone, down to the stored body and no further.
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" more");
  await expect(editor).toHaveText("Stored body more");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Control+z");
  await expect(editor).toHaveText("Stored body");
  await page.waitForTimeout(900);
  expect((await stored(page)).contentText).toBe("Stored body");
});

test("a rename from the library survives a body save that was already under way", async ({ page }) => {
  await openApp(page, "note-1", { note: storedNote, save: "hold", emitNoteSaveEvents: true });
  await page.locator(".tiptap").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("!");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSaves.length)).toBe(1);
  await patchNote(page, { title: "Renamed" });
  await expect(titleField(page)).toHaveValue("Renamed");
  await page.evaluate(() => (window as any).__mock.releaseSaves());
  await expect.poll(() => stored(page)).toEqual({ title: "Renamed", contentText: "Stored body!" });
  await page.keyboard.type("?");
  await expect.poll(() => stored(page)).toEqual({ title: "Renamed", contentText: "Stored body!?" });
  await expect(titleField(page)).toHaveValue("Renamed");
});

for (const { fontSize, wrapped } of [{ fontSize: 13, wrapped: false }, { fontSize: 20, wrapped: false }, { fontSize: 13, wrapped: true }]) test(`${fontSize}px${wrapped ? ", one wrapped paragraph" : ""}: extending a selection with the keyboard keeps its moving end in view`, async ({ page }) => {
  const lines = wrapped ? ["Several words that wrap many times in a small note. ".repeat(24).trim()] : Array.from({ length: 30 }, (_, index) => `Line ${index + 1}`);
  const doc = JSON.stringify({ type: "doc", content: lines.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })) });
  await page.setViewportSize({ width: 260, height: 240 });
  await openApp(page, "note-1", { fontSize, note: { doc, contentText: lines.join("\n") } });
  // Opening the note puts the caret at its end, a moment later.
  await expect(async () => {
    await page.locator(".tiptap").focus();
    await page.keyboard.press("Control+Home");
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => window.getSelection()!.focusOffset)).toBe(0);
  }).toPass();
  /** How far the line of the moving end sticks out of the text area. Inside a wrapped paragraph
   *  that is the last highlighted line; between paragraphs the caret waits before the next one. */
  const hidden = () => page.locator(".tiptap").evaluate((editor, wrapped) => {
    const area = editor.parentElement!.getBoundingClientRect();
    const selection = window.getSelection()!;
    const node = selection.focusNode!;
    const line = wrapped ? [...selection.getRangeAt(0).getClientRects()].at(-1)!
      : (node instanceof Element ? node : node.parentElement!).getBoundingClientRect();
    return Math.max(0, area.top - line.top, line.bottom - area.bottom);
  }, wrapped);
  for (let i = 0; i < 20; i++) await page.keyboard.press("Shift+ArrowDown");
  await expect.poll(hidden).toBeLessThan(4);
  // Past the top edge of the view, line by line.
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press("Shift+ArrowUp");
    await expect.poll(hidden, `up ${i + 1}`).toBeLessThan(4);
  }
});

test("a rename from the library is taken over while the title field is focused but unedited", async ({ page }) => {
  await openApp(page, "note-1", { note: storedNote });
  await titleField(page).click();
  await patchNote(page, { title: "Renamed" });
  await expect(titleField(page)).toHaveValue("Renamed");
  await page.locator(".tiptap").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("!");
  await expect.poll(() => stored(page)).toEqual({ title: "Renamed", contentText: "Stored body!" });
});

test("a title being typed in the note wins over a rename from the library", async ({ page }) => {
  await openApp(page, "note-1", { note: storedNote, save: "hold", emitNoteSaveEvents: true });
  await titleField(page).fill("Typed here ");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingSaves.length)).toBe(1);
  await patchNote(page, { title: "Renamed" });
  await page.waitForTimeout(200);
  await expect(titleField(page)).toHaveValue("Typed here ");
  await page.evaluate(() => (window as any).__mock.releaseSaves());
  await expect.poll(async () => (await stored(page)).title.trim()).toBe("Typed here");
  await expect(titleField(page)).toHaveValue("Typed here ");
});
