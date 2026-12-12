import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

test("an image clip offers copying the text Windows reads in it (PRD-0.2 G-01)", async ({ page }) => {
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#ddeeff"/></svg>',
  }));
  await openApp(page, "flyout", { clips: [
    { id: 7, kind: "image", preview: "Screenshot", blobHash: "e".repeat(64), width: 200, height: 100 },
    { id: 8, kind: "text", preview: "Plain words" },
  ] });
  await page.locator("#clip-8").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy text in image" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.locator("#clip-7").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy text in image" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "clip_copy_image_text").map((c: any) => c.args))).toEqual([{ id: 7 }]);
  await expect(page.getByRole("status").filter({ hasText: "Copied the text in the image" })).toBeVisible();
});
