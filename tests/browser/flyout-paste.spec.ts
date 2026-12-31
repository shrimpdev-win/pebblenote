import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

type MockWindow = Window & { __mock: { calls: { cmd: string; args: unknown }[] } };
const calls = (page: Page, cmd: string) => page.evaluate((cmd) => {
  // openApp's transport mock records every command on window.__mock.
  const harness = window as unknown as MockWindow;
  return harness.__mock.calls.filter((call) => call.cmd === cmd).map((call) => call.args);
}, cmd);

test("the current card offers Paste and a hovered card every action; one click pastes that card", async ({ page }) => {
  await openApp(page, "flyout", { clips: [{ id: 1, preview: "First clip" }, { id: 2, preview: "Second clip" }] });
  const current = page.locator("#clip-1"), other = page.locator("#clip-2");
  await expect(current).toHaveAttribute("aria-selected", "true");
  // Without the pointer only the current card shows an action, and it is Paste.
  await expect(current.getByRole("button")).toHaveCount(1);
  await expect(current.getByRole("button", { name: "Paste (Enter)", exact: true })).toContainText("Paste");
  await expect(other.getByRole("button")).toHaveCount(0);

  await other.hover();
  await expect(other.getByRole("button")).toHaveCount(5);
  const paste = other.getByRole("button", { name: "Paste (Enter)", exact: true });
  await paste.click();
  expect(await calls(page, "clip_paste")).toEqual([{ id: 2 }]);
  for (const cmd of ["clip_copy", "clip_delete", "flyout_hide"]) expect(await calls(page, cmd)).toEqual([]);
  await expect(page.getByRole("option")).toHaveCount(2);
  // A double-click pastes once, not twice.
  await paste.dblclick();
  expect(await calls(page, "clip_paste")).toEqual([{ id: 2 }, { id: 2 }]);

  await page.getByRole("button", { name: "Select multiple", exact: true }).click();
  await other.hover();
  await expect(page.getByRole("option").getByRole("button")).toHaveCount(0);
});

// A card in the lower half of the window has no room below its button, and the smallest window
// at the largest text none above or below.
for (const { width, height, fontSize, id } of [
  { width: 396, height: 616, fontSize: 13, id: 6 },
  { width: 320, height: 360, fontSize: 20, id: 1 },
]) {
  test(`the More menu never covers its button at ${width}x${height} with ${fontSize}px text`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openApp(page, "flyout", { fontSize, clips: Array.from({ length: 8 }, (_, index) => ({ id: index + 1, preview: `Clip ${index + 1}` })) });
    const card = page.locator(`#clip-${id}`);
    await card.hover();
    const more = card.getByRole("button", { name: "More actions", exact: true });
    await more.click();
    const menu = page.getByRole("menu");
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await expect(menu).toBeInViewport({ ratio: 1 });
    const button = (await more.boundingBox())!, box = (await menu.boundingBox())!;
    expect(box.x + box.width <= button.x || box.x >= button.x + button.width || box.y + box.height <= button.y || box.y >= button.y + button.height).toBe(true);
    // The second click of a double-click lands on an item without running it.
    const item = (await menu.getByRole("menuitem", { name: /^Paste/ }).first().boundingBox())!;
    await page.mouse.move(item.x + item.width / 2, item.y + item.height / 2);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await expect(menu).toBeVisible();
    expect(await calls(page, "clip_paste")).toEqual([]);
    // Pressing the button again closes the menu and does not reopen it.
    await more.click();
    await expect(menu).toHaveCount(0);
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("listbox")).toBeFocused();
  });
}

test("a double-click on the tag button of a low card opens its tags beside it and changes none", async ({ page }) => {
  await page.setViewportSize({ width: 396, height: 616 });
  await openApp(page, "flyout", {
    clips: Array.from({ length: 8 }, (_, index) => ({ id: index + 1, preview: `Clip ${index + 1}` })),
    tags: ["Work", "Home", "Receipts", "Ideas"].map((name, index) => ({ id: index + 1, name, color: "#2563eb", clipCount: 0 })),
  });
  const card = page.locator("#clip-6");
  await card.hover();
  const opener = card.getByRole("button", { name: "Assign tags", exact: true });
  await opener.dblclick();
  const popover = page.getByRole("dialog", { name: "Assign tags", exact: true });
  await expect(popover).toBeInViewport({ ratio: 1 });
  const button = (await opener.boundingBox())!, box = (await popover.boundingBox())!;
  expect(box.y + box.height <= button.y || box.y >= button.y + button.height || box.x + box.width <= button.x).toBe(true);
  expect(await calls(page, "clip_tag_toggle")).toEqual([]);
  // A later press on the same button closes it.
  await opener.click();
  await expect(popover).toHaveCount(0);
});
