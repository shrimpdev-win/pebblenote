import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

test("note toolbar names include current font and visible size with a separate description", async ({ page }) => {
  const text = "Keep the editor text while choosing formatting.";
  const doc = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  await openApp(page, "note-1", { note: { doc } });
  await page.locator(".tiptap").focus();
  await expect(page.getByRole("main")).toContainText(text);
  const font = page.getByRole("button", { name: /^Font:/ });
  const size = page.getByRole("button", { name: /^Font size:/ });
  const description = "Applies to the selected text, or to the whole note if nothing is selected.";
  await expect(font).toHaveAccessibleName("Font: Default font");
  await expect(size).toHaveAccessibleName("Font size: 14");
  await expect(font).toHaveAccessibleDescription(description);
  await expect(size).toHaveAccessibleDescription(description);
  await font.click();
  await page.getByRole("option", { name: "Arial", exact: true }).click();
  await expect(font).toHaveAccessibleName("Font: Arial");
  await size.click();
  await page.getByRole("option", { name: "20px", exact: true }).click();
  await expect(size).toHaveText("20");
  await expect(size).toHaveAccessibleName("Font size: 20");
  await expect(page.locator(".tiptap")).toHaveText(text);
  await expect(page.getByRole("button", { name: "Text color / Highlight", exact: true })).toBeVisible();
});

test("a toolbar menu opened from the keyboard takes the focus, moves with the arrows and gives it back", async ({ page }) => {
  const doc = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Keep this note" }] }] });
  await openApp(page, "note-1", { note: { doc } });
  const editor = page.locator(".tiptap");
  await editor.focus();
  await page.keyboard.press("Control+Home");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight");

  const size = page.getByRole("button", { name: /^Font size:/ });
  const sizes = page.getByRole("listbox", { name: "Font size" });
  await size.focus();
  await page.keyboard.press("Enter");
  await expect(sizes.getByRole("option", { name: "Default", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(sizes.getByRole("option", { name: "10px", exact: true })).toBeFocused();
  await page.keyboard.press("End");
  await expect(sizes.getByRole("option", { name: "36px", exact: true })).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowUp");
  await expect(sizes.getByRole("option", { name: "36px", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sizes).toHaveCount(0);
  await expect(size).toBeFocused();

  // Choosing goes back to the text, and only the selected word changes.
  await page.keyboard.press("Enter");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(editor).toBeFocused();
  await expect(editor.locator('span[style*="font-size: 36px"]')).toHaveText("Keep");
  // Reopened, the focus starts on the size in use.
  await size.focus();
  await page.keyboard.press("Enter");
  await expect(sizes.getByRole("option", { name: "36px", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");

  const color = page.getByRole("button", { name: "Text color / Highlight", exact: true });
  await color.focus();
  await page.keyboard.press("Enter");
  const highlight = page.getByRole("button", { name: "Highlight", exact: true });
  await expect(highlight).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("button", { name: "Text color: Black", exact: true })).toBeFocused();
  await page.keyboard.press("End");
  await expect(page.getByRole("button", { name: "Clear text color", exact: true })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(highlight).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(editor).toBeFocused();
  await expect(editor.locator("mark")).toHaveText("Keep");
});

test("Tab past a toolbar menu closes it and goes on from the button that opened it", async ({ page }) => {
  await page.setViewportSize({ width: 200, height: 160 });
  await openApp(page, "note-1");
  await page.locator(".tiptap").focus();
  const color = page.getByRole("button", { name: "Text color / Highlight", exact: true });
  const menu = page.getByRole("group", { name: "Text color", exact: true });
  await color.focus();
  await page.keyboard.press("Enter");
  await menu.getByRole("button", { name: "Apply", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Font:/ })).toBeFocused();

  await color.focus();
  await page.keyboard.press("Enter");
  await expect(menu.getByRole("button", { name: "Highlight", exact: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(menu).toHaveCount(0);
  await expect(color).toBeFocused();

  // A menu opened with the mouse goes too once the focus moves back into the text.
  await color.click();
  await page.getByRole("button", { name: "Bold (Ctrl+B)", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator(".tiptap")).toBeFocused();
  await expect(menu).toHaveCount(0);
});
