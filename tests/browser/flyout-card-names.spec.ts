import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

test("file cards announce the visible file summary and keep complete paths as their description", async ({ page }) => {
  const paths = "C:\\Images\\Report.txt\nC:\\Images\\Notes.txt";
  await openApp(page, "flyout", { clips: [
    { id: 1, kind: "files", preview: paths },
    { id: 2, kind: "files", preview: "C:\\Images\\Single.txt", pinned: true },
    { id: 3, preview: "Another clipboard item" },
  ] });
  await expect(page.getByRole("main")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Clipboard", exact: true })).toBeVisible();
  await expect(page.locator("#clip-1")).toHaveAccessibleName(/Files .* Report\.txt and 1 more$/);
  await expect(page.locator("#clip-1")).toHaveAccessibleDescription(paths.replace("\n", " "));
  await expect(page.locator("#clip-2")).toHaveAccessibleName(/^Pinned .* Single\.txt$/);
  await expect(page.locator("#clip-2")).toHaveAccessibleDescription("C:\\Images\\Single.txt");
  await expect(page.locator("#clip-3")).toHaveAccessibleName(/Text .* Another clipboard item$/);
});
