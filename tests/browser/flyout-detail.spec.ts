import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

type MockWindow = Window & { __mock: { calls: { cmd: string; args: unknown }[] } };
const calls = (page: Page, cmd: string) => page.evaluate((cmd) => {
  // openApp's transport mock records every command on window.__mock.
  const harness = window as unknown as MockWindow;
  return harness.__mock.calls.filter((call) => call.cmd === cmd).map((call) => call.args);
}, cmd);

async function openDetail(page: Page, fullText = "Short text", fontSize = 13, tags = ["Work"]) {
  await openApp(page, "flyout", { fontSize, tags: tags.map((name, index) => ({ id: index + 1, name })), clips: [{ id: 1, preview: "Short text", fullText, tagIds: [] }] });
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Space");
  const dialog = page.getByRole("dialog", { name: "Details", exact: true });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  // The text area is the dialog's one scrollable region, and the keys start there.
  const text = dialog.locator('[tabindex="0"]');
  await expect(text).toBeFocused();
  return { dialog, button, text };
}

test("Tab and Shift+Tab cycle through every control of the detail dialog", async ({ page }) => {
  const { dialog, button, text } = await openDetail(page);
  await page.keyboard.press("Tab");
  await expect(button("Work")).toBeFocused();
  await page.keyboard.press("Tab");
  const input = dialog.getByRole("textbox", { name: "Add & assign new tag…", exact: true });
  await expect(input).toBeFocused();
  await page.keyboard.type("New tag");
  await expect(input).toHaveValue("New tag");
  for (const name of ["Add", "Close", "Copy", "Paste"]) {
    await page.keyboard.press("Tab");
    await expect(button(name)).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(text).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(button("Paste")).toBeFocused();
});

test("arrows and End scroll the text, and Enter pastes it and closes", async ({ page }) => {
  const { dialog, text } = await openDetail(page, "Meeting notes, line by line.\n".repeat(400));
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => text.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press("End");
  await expect.poll(() => text.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThan(2);
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  expect(await calls(page, "clip_paste")).toEqual([{ id: 1 }]);
});

test("Shift+Enter on the text pastes it as plain text and closes", async ({ page }) => {
  const { dialog } = await openDetail(page);
  await page.keyboard.press("Shift+Enter");
  await expect(dialog).toHaveCount(0);
  expect(await calls(page, "clip_paste_plain")).toEqual([{ id: 1 }]);
  expect(await calls(page, "clip_paste")).toEqual([]);
});

test("over a picture the dialog itself has the focus and Enter pastes", async ({ page }) => {
  await openApp(page, "flyout", { clips: [{ id: 1, kind: "image", blobHash: "a".repeat(64), width: 200, height: 100 }] });
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Space");
  const dialog = page.getByRole("dialog", { name: "Preview", exact: true });
  await expect(dialog).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  expect(await calls(page, "clip_paste")).toEqual([{ id: 1 }]);
});

test("Space presses the focused control and closes only from the text or surface", async ({ page }) => {
  const { dialog, button, text } = await openDetail(page);
  const chip = button("Work");
  await chip.focus();
  await page.keyboard.press("Space");
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect(chip).toBeFocused();
  expect(await calls(page, "clip_tag_toggle")).toEqual([{ clipId: 1, tagId: 1, assigned: true }]);
  await expect(dialog).toBeVisible();
  await text.focus();
  await page.keyboard.press("Space");
  await expect(dialog).toHaveCount(0);
});

// The add field gives its room to the text where the window is too short for both.
for (const { width, height, fontSize, addField } of [
  { width: 396, height: 616, fontSize: 13, addField: true },
  { width: 320, height: 360, fontSize: 20, addField: false },
]) {
  test(`a very long clip keeps the tags and buttons in view at ${width}x${height} with ${fontSize}px text`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    // Enough tags to wrap onto several rows: the list scrolls instead of pushing the buttons out.
    const tags = ["Work", "Personal", "Receipts", "Design references", "Invoices", "Travel plans"];
    const { dialog, button, text } = await openDetail(page, "Meeting notes, line by line.\n".repeat(400), fontSize, tags);
    for (const control of [button("Work"), button("Paste"), button("Copy"), button("Close")]) {
      await expect(control).toBeInViewport({ ratio: 1 });
    }
    if (addField) await expect(dialog.getByRole("textbox")).toBeInViewport({ ratio: 1 });
    else await expect(dialog.getByRole("textbox")).toHaveCount(0);
    expect(await text.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  });
}
