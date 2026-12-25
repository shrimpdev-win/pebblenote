import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jULsAAAAASUVORK5CYII=", "base64");
const p = (text = "") => ({ type: "paragraph", ...(text ? { content: [{ type: "text", text }] } : {}) });
/** A stored image named by the repeated letter of its hash; the mock names uploads after their first byte (1 = a). */
const image = (name: string) => ({ type: "image", attrs: { src: `http://mmblob.localhost/orig/${name.repeat(64)}` } });

async function openNote(page: Page, content: unknown[]) {
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({ contentType: "image/png", body: PNG }));
  await openApp(page, "note-1", { note: { doc: JSON.stringify({ type: "doc", content }), contentText: "stored", contentMd: "stored" } });
  await expect(page.locator(".tiptap")).toHaveAttribute("contenteditable", "true");
}

/** Pastes one batch of images: "ab" is two files, a then b. */
async function paste(page: Page, names: string) {
  const images = page.locator(".tiptap img");
  const before = await images.count();
  await page.locator(".tiptap").evaluate((el, names) => {
    const data = new DataTransfer();
    for (const name of names) data.items.add(new File([new Uint8Array([name.charCodeAt(0) - 96])], `${name}.png`, { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, names);
  await expect(images).toHaveCount(before + names.length);
}

/** The saved document in short: images as [a], lines as their text, lists and quotes in parentheses. */
const saved = (page: Page) => page.evaluate(() => {
  const show = (node: any): string => {
    if (node.type === "image") return `[${node.attrs.src.at(-1)}]`;
    if (node.type === "paragraph") return `"${(node.content ?? []).map((part: any) => part.text).join("")}"`;
    return `(${(node.content ?? []).map(show).join(" ")})`;
  };
  return JSON.parse((window as any).__mock.note.doc).content.map(show).join(" ");
});

test("images pasted one after another into an empty note all stay, and typing continues below them", async ({ page }) => {
  await openNote(page, [p()]);
  await page.locator(".tiptap").click();
  await paste(page, "a");
  await paste(page, "b");
  await page.keyboard.type("text");
  await expect.poll(() => saved(page)).toBe('[a] [b] "text"');
});

test("typing right after pasting an image keeps the image", async ({ page }) => {
  await openNote(page, [p()]);
  await page.locator(".tiptap").click();
  await paste(page, "a");
  await page.keyboard.type("text");
  await expect.poll(() => saved(page)).toBe('[a] "text"');
});

test("several images in one paste keep their order in an empty note", async ({ page }) => {
  await openNote(page, [p()]);
  await page.locator(".tiptap").click();
  await paste(page, "abc");
  await page.keyboard.type("text");
  await expect.poll(() => saved(page)).toBe('[a] [b] [c] "text"');
});

test("pasting on an empty line above an image does not endanger that image", async ({ page }) => {
  await openNote(page, [p("top"), p(), image("d"), p("end")]);
  await page.locator(".tiptap p").nth(1).click();
  await paste(page, "a");
  await page.keyboard.type("text");
  await expect.poll(() => saved(page)).toBe('"top" [a] "text" [d] "end"');
});

test("images pasted into an empty list item stay there in order, with the cursor", async ({ page }) => {
  await openNote(page, [{ type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [p()] }] }, p()]);
  await page.locator(".tiptap li p").click();
  await paste(page, "ab");
  await page.keyboard.type("text");
  await expect.poll(() => saved(page)).toBe('(("text" [a] [b])) ""');
});

test("pasting over a selected image replaces that image only", async ({ page }) => {
  await openNote(page, [image("c"), image("d"), p("end")]);
  await page.locator(".tiptap img").first().click();
  await expect(page.locator(".tiptap .ProseMirror-selectednode")).toHaveCount(1);
  await page.locator(".tiptap").evaluate((el) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([1])], "a.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => saved(page)).toBe('[a] [d] "end"');
  await paste(page, "b");
  await expect.poll(() => saved(page)).toContain("[d]");
  expect(await saved(page)).toContain("[a]");
});
