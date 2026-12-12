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
  await expect(size).toHaveText("20▾");
  await expect(size).toHaveAccessibleName("Font size: 20");
  await expect(page.locator(".tiptap")).toHaveText(text);
  await expect(page.getByRole("button", { name: "Text color / Highlight", exact: true })).toBeVisible();
});
