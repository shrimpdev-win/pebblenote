import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

// Include the real scrollbar height used by the compact, horizontally scrolling row.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const cases = [
  { name: "default", width: 260, height: 240, fontSize: 13, bodyHeight: 179 },
  { name: "default with large text", width: 260, height: 240, fontSize: 20, bodyHeight: 87.57 },
  { name: "minimum", width: 200, height: 160, fontSize: 13, bodyHeight: 91 },
  // The smallest note drops the row's scrollbar and top line, so the text keeps two lines.
  { name: "minimum with large text", width: 200, height: 160, fontSize: 20, bodyHeight: 44 },
  { name: "wide", width: 360, height: 300, fontSize: 13, bodyHeight: 239 },
  // Too narrow for every button: the row scrolls sideways instead of wrapping into the text.
  { name: "narrow and tall", width: 200, height: 300, fontSize: 13, bodyHeight: 231 },
];

for (const sample of cases) test(`${sample.name}: formatting targets preserve editing space and stay reachable`, async ({ page }) => {
  await page.setViewportSize({ width: sample.width, height: sample.height });
  const text = "Keep this editable while navigating formatting.";
  await openApp(page, "note-1", { fontSize: sample.fontSize, note: { doc: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }) } });
  const editor = page.locator(".tiptap");
  const controls = page.getByRole("button", { name: "Bold (Ctrl+B)", exact: true }).locator("..");
  const buttons = controls.locator(":scope > button");
  await expect(buttons).toHaveCount(9);
  // The toolbar takes room only while the note is hovered or being edited.
  await editor.focus();
  const bodyHeight = await editor.evaluate(el => el.parentElement!.getBoundingClientRect().height / Number(document.documentElement.style.zoom || 1));
  expect(bodyHeight).toBeCloseTo(sample.bodyHeight, 0);
  expect(await editor.evaluate(el => {
    const body = el.parentElement!, style = getComputedStyle(body);
    return body.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) >= parseFloat(getComputedStyle(el).lineHeight);
  })).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  await editor.focus();
  for (let index = 0; index < 9; index++) {
    await page.keyboard.press("Tab");
    const button = buttons.nth(index);
    await expect(button).toBeFocused();
    const target = await button.evaluate(el => {
      const rect = el.getBoundingClientRect(), parent = el.parentElement!.getBoundingClientRect();
      const zoom = Number(document.documentElement.style.zoom || 1);
      // The centered 24px square fits inside the rounded 28px target and must
      // really hit that button, including after scrolling the compact row.
      const hit = [-11.9, 0, 11.9].every(x => [-11.9, 0, 11.9].every(y => {
        const found = document.elementFromPoint(rect.x + rect.width / 2 + x * zoom, rect.y + rect.height / 2 + y * zoom);
        return found === el || Boolean(found && el.contains(found));
      }));
      return { width: rect.width / zoom, height: rect.height / zoom, hit,
        revealed: rect.left >= parent.left - .5 && rect.right <= parent.right + .5,
        insetFocus: getComputedStyle(el).outlineOffset };
    });
    expect(target.width).toBeGreaterThanOrEqual(27.98);
    expect(target.height).toBeGreaterThanOrEqual(27.98);
    expect(target.hit).toBe(true);
    expect(target.revealed).toBe(true);
    expect(parseFloat(target.insetFocus)).toBeLessThan(0);
  }

  for (const kind of ["list", "color", "font", "size"]) {
    const trigger = controls.locator(`[aria-controls="note-toolbar-${kind}"]`);
    await trigger.focus();
    await page.keyboard.press("Enter");
    const popup = page.locator(`#note-toolbar-${kind}`);
    await expect(popup).toBeVisible();
    expect(await popup.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
    })).toBe(true);
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
  }
  await editor.focus();
  await page.keyboard.press("Control+b");
  await expect(buttons.first()).toHaveAttribute("aria-pressed", "true");
  await expect(editor).toHaveText(text);
});

// Small notes at the default and minimum window sizes, up to the largest text.
const small = [
  { width: 260, height: 240, fontSize: 13, shelfWhileEditing: true, low: false },
  { width: 260, height: 240, fontSize: 20, shelfWhileEditing: false, low: true },
  { width: 220, height: 200, fontSize: 20, shelfWhileEditing: false, low: true },
  { width: 200, height: 160, fontSize: 13, shelfWhileEditing: false, low: true },
  { width: 200, height: 160, fontSize: 20, shelfWhileEditing: false, low: true },
];

for (const size of small) test(`${size.width}x${size.height} at ${size.fontSize}px: two lines stay readable while editing a note with shelf items`, async ({ page }) => {
  await page.setViewportSize(size);
  const doc = JSON.stringify({ type: "doc", content: Array.from({ length: 30 }, (_, index) => ({ type: "paragraph", content: [{ type: "text", text: `line ${index + 1}` }] })) });
  await openApp(page, "note-1", { fontSize: size.fontSize, note: { doc, contentText: "line" }, items: [{ label: "Editor" }, { label: "Site" }, { label: "Chrome" }] });
  const shelf = page.locator("[data-note-items]");
  const toolbar = page.getByRole("button", { name: "Text color / Highlight", exact: true });
  await expect(shelf.getByRole("listitem")).toHaveCount(3);
  // In a low note, pointing at it leaves the lines alone; only editing brings the toolbar.
  await page.mouse.move(60, 60);
  await expect(toolbar).toHaveCSS("pointer-events", size.low ? "none" : "auto");
  await page.locator(".tiptap").focus();
  await expect(toolbar).toHaveCSS("pointer-events", "auto");
  await expect(shelf).toBeVisible({ visible: size.shelfWhileEditing });
  const readable = await page.locator(".tiptap").evaluate((editor) => {
    const body = editor.parentElement!.getBoundingClientRect();
    return [...editor.querySelectorAll("p")].filter((line) => {
      const box = line.getBoundingClientRect();
      return box.top >= body.top - 0.5 && box.bottom <= body.bottom + 0.5 && line.contains(document.elementFromPoint(box.x + 4, box.y + box.height / 2));
    }).length;
  });
  expect(readable).toBeGreaterThanOrEqual(2);
});

test("minimum window with large text keeps the first and last editing lines visible", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 200, height: 160 });
  const doc = JSON.stringify({ type: "doc", content: Array.from({ length: 30 }, (_, index) => ({ type: "paragraph", content: [{ type: "text", text: `Line ${String(index + 1).padStart(2, "0")}` }] })) });
  await openApp(page, "note-1", { fontSize: 20, note: { doc } });
  const editor = page.locator(".tiptap");
  const caretVisible = () => editor.evaluate(el => {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return false;
    const caret = selection.getRangeAt(0).getBoundingClientRect();
    const body = el.parentElement!.getBoundingClientRect();
    return caret.height > 0 && caret.top >= body.top - .5 && caret.bottom <= body.bottom + .5;
  });
  await editor.focus();
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("START ");
  await expect(editor.locator("p").first()).toHaveText("START Line 01");
  await expect.poll(caretVisible).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("first-line.png") });
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" END");
  await expect(editor.locator("p").last()).toHaveText("Line 30 END");
  await expect.poll(caretVisible).toBe(true);
  expect(await editor.evaluate(el => el.parentElement!.scrollTop)).toBeGreaterThan(0);
  await page.screenshot({ path: testInfo.outputPath("last-line.png") });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toContain("START Line 01");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.note.contentText)).toContain("Line 30 END");
});
