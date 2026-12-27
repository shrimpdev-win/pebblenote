import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./mock";

const calls = (page: Page, cmd: string) =>
  page.evaluate(
    (cmd) => (window as any).__mock.calls.filter((call: any) => call.cmd === cmd).map((call: any) => call.args),
    cmd,
  );

async function openClipboardSection(page: Page) {
  await page.locator("nav button").nth(2).click();
  await expect(page.getByRole("button", { name: "Choose from running apps", exact: true })).toBeVisible();
}

test("settings per-app rules toggle exclusion, assign and create auto-tags in one click, prune deleted tags, and remove rules", async ({ page }) => {
  await openApp(page, "settings", {
    tags: [
      { id: 1, name: "Work", color: "#2563eb", clipCount: 2 },
      { id: 2, name: "Design", color: "#059669", clipCount: 1 },
    ],
    settings: {
      appRules: [
        { exe: "KeePassXC.exe", exclude: true, autoTagIds: [] },
        { exe: "Code.exe", exclude: true, autoTagIds: [] },
        { exe: "Slack.exe", exclude: true, autoTagIds: [] },
      ],
    },
    exclusionCandidates: {
      running: [
        { exe: "Code.exe", name: "Visual Studio Code" },
        { exe: "KeePassXC.exe", name: "KeePassXC" },
      ],
      recent: [],
    },
  });
  await openClipboardSection(page);

  // 1. Toggle "Do not record" OFF and back ON for KeePassXC.exe via upsert_app_rule.
  const keepassSwitch = page.getByRole("switch", { name: "KeePassXC.exe: Do not record", exact: true });
  await expect(keepassSwitch).toHaveAttribute("aria-checked", "true");
  await keepassSwitch.click();
  await expect(keepassSwitch).toHaveAttribute("aria-checked", "false");
  expect((await calls(page, "upsert_app_rule")).at(-1)).toEqual({
    exe: "KeePassXC.exe",
    exclude: false,
    autoTagIds: [],
  });
  expect(await page.evaluate(() => (window as any).__mock.settings.excludedApps)).toEqual(["Code.exe", "Slack.exe"]);

  // Candidate picker reflects non-excluded rules as "Added" instead of "Excluded".
  await page.getByRole("button", { name: "Choose from running apps", exact: true }).click();
  const picker = page.getByRole("region", { name: "Running apps", exact: true });
  await expect(picker.getByRole("button", { name: /KeePassXC/ })).toContainText("Added");
  await expect(picker.getByRole("button", { name: /Visual Studio Code/ })).toContainText("Excluded");
  await picker.getByRole("button", { name: "Dismiss", exact: true }).click();

  await keepassSwitch.click();
  await expect(keepassSwitch).toHaveAttribute("aria-checked", "true");
  expect((await calls(page, "upsert_app_rule")).at(-1)).toEqual({
    exe: "KeePassXC.exe",
    exclude: true,
    autoTagIds: [],
  });

  // 2. Picking an auto-tag on an excluded app switches exclude OFF in one click.
  const codeSwitch = page.getByRole("switch", { name: "Code.exe: Do not record", exact: true });
  await expect(codeSwitch).toHaveAttribute("aria-checked", "true");
  await page.getByRole("button", { name: "Code.exe: + Tag", exact: true }).click();
  const codePopover = page.getByRole("group", { name: "Choose auto-tags for Code.exe", exact: true });
  await expect(codePopover).toBeVisible();
  await codePopover.getByRole("checkbox", { name: "Work", exact: true }).click();

  await expect(codeSwitch).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("button", { name: "Remove auto-tag 'Work' from Code.exe", exact: true })).toBeVisible();
  expect((await calls(page, "upsert_app_rule")).at(-1)).toEqual({
    exe: "Code.exe",
    exclude: false,
    autoTagIds: [1],
  });
  expect(await page.evaluate(() => (window as any).__mock.settings.excludedApps)).toEqual(["KeePassXC.exe", "Slack.exe"]);

  // Closing the popover with Escape restores focus to the "+ Tag" button.
  await page.keyboard.press("Escape");
  await expect(codePopover).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Code.exe: + Tag", exact: true })).toBeFocused();

  // 3. Creating a brand-new auto-tag inline on an excluded app creates the tag and switches exclude OFF.
  const slackSwitch = page.getByRole("switch", { name: "Slack.exe: Do not record", exact: true });
  await expect(slackSwitch).toHaveAttribute("aria-checked", "true");
  await page.getByRole("button", { name: "Slack.exe: + Tag", exact: true }).click();
  const slackPopover = page.getByRole("group", { name: "Choose auto-tags for Slack.exe", exact: true });
  const newTagInput = slackPopover.getByLabel("Add & assign new tag…");
  await newTagInput.fill("Team");
  await newTagInput.press("Enter");

  await expect(slackSwitch).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("button", { name: "Remove auto-tag 'Team' from Slack.exe", exact: true })).toBeVisible();
  expect(await calls(page, "tag_create")).toEqual([{ name: "Team", color: "#d97706" }]);
  expect((await calls(page, "upsert_app_rule")).at(-1)).toEqual({
    exe: "Slack.exe",
    exclude: false,
    autoTagIds: [3],
  });

  // 4. Removing an auto-tag chip via its × button keeps the rule with empty autoTagIds.
  await page.getByRole("button", { name: "Remove auto-tag 'Work' from Code.exe", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove auto-tag 'Work' from Code.exe", exact: true })).toHaveCount(0);
  expect((await calls(page, "upsert_app_rule")).at(-1)).toEqual({
    exe: "Code.exe",
    exclude: false,
    autoTagIds: [],
  });

  // 5. Deleting a tag externally prunes it from saved app rules cleanly.
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.invoke("tag_delete", { id: 3 }));
  await expect(page.getByRole("button", { name: "Remove auto-tag 'Team' from Slack.exe", exact: true })).toHaveCount(0);

  // 6. Removing a non-excluded rule uses remove_app_rule; removing a pure exclusion uses set_app_exclusion(false).
  await page.getByRole("button", { name: "Code.exe: Remove", exact: true }).click();
  await expect(page.getByRole("button", { name: "Code.exe: Remove", exact: true })).toHaveCount(0);
  expect(await calls(page, "remove_app_rule")).toEqual([{ exe: "Code.exe" }]);

  await page.getByRole("button", { name: "KeePassXC.exe: Remove", exact: true }).click();
  await expect(page.getByRole("button", { name: "KeePassXC.exe: Remove", exact: true })).toHaveCount(0);
  expect(await calls(page, "set_app_exclusion")).toEqual([{ exe: "KeePassXC.exe", excluded: false }]);
});

test("settings shortcut unbind clears to None/지정 안 함, removes conflict warning, persists empty string, and Default restores it", async ({ page }) => {
  await openApp(page, "settings", {
    shortcuts: [
      { action: "flyout", accelerator: "Ctrl+Shift+V" },
      { action: "newNote", accelerator: "Ctrl+Shift+N" },
      { action: "toggleNotes", accelerator: "Ctrl+Shift+H" },
    ],
  });

  await page.getByRole("button", { name: "Shortcuts", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Shortcuts", exact: true })).toBeVisible();

  const flyoutConflict = page.getByRole("note").filter({ hasText: "Open clipboard history" });
  await expect(flyoutConflict).toBeVisible();

  const clearFlyout = page.getByRole("button", { name: "Open clipboard history: Clear", exact: true });
  const defaultFlyout = page.getByRole("button", { name: "Open clipboard history: Default", exact: true });
  await expect(clearFlyout).toBeEnabled();

  // Clicking Clear unbinds the shortcut, persists "", hides its conflict warning, and disables Clear.
  await clearFlyout.click();
  expect(await calls(page, "shortcut_set")).toEqual([{ action: "flyout", accelerator: "" }]);
  expect(await page.evaluate(() => (window as any).__mock.shortcuts.find((s: any) => s.action === "flyout")?.accelerator)).toBe("");

  const flyoutRecorder = page.getByRole("button", { name: "Open clipboard history None", exact: true });
  await expect(flyoutRecorder).toBeVisible();
  await expect(flyoutRecorder.locator("kbd")).toHaveCount(0);
  await expect(clearFlyout).toBeDisabled();
  await expect(flyoutConflict).toHaveCount(0);

  // Help section shows "None" for the unbound global shortcut.
  await page.getByRole("button", { name: "Help & about", exact: true }).click();
  await expect(page.locator("main dt em", { hasText: "None" })).toBeVisible();

  // Korean localization shows "지정 안 함", "해제", and "기본값".
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    Object.assign(mock.settings, { language: "ko", resolvedLanguage: "ko" });
    mock.emit("settings://changed", { ...mock.settings });
  });
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  await page.getByRole("button", { name: "단축키", exact: true }).click();
  await expect(page.getByRole("button", { name: "클립보드 히스토리 열기 지정 안 함", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "클립보드 히스토리 열기: 해제", exact: true })).toBeDisabled();

  // Switch back to English and verify Default restores the shortcut, re-enables Clear, and restores conflict note.
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    Object.assign(mock.settings, { language: "en", resolvedLanguage: "en" });
    mock.emit("settings://changed", { ...mock.settings });
  });
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await defaultFlyout.click();
  expect(await calls(page, "shortcut_reset")).toEqual([{ action: "flyout" }]);
  expect(await page.evaluate(() => (window as any).__mock.shortcuts.find((s: any) => s.action === "flyout")?.accelerator)).toBe("Ctrl+Shift+V");
  await expect(clearFlyout).toBeEnabled();
  await expect(flyoutConflict).toBeVisible();
});

test("welcome screen renders None/지정 안 함 without conflict banner when a shortcut is unbound", async ({ page }) => {
  await openApp(page, "welcome", {
    shortcuts: [
      { action: "flyout", accelerator: "" },
      { action: "newNote", accelerator: "Ctrl+Shift+M" },
      { action: "toggleNotes", accelerator: "Ctrl+Shift+H" },
    ],
  });
  const section = page.getByRole("region", { name: "Shortcuts", exact: true });
  await expect(section.locator("dt").first()).toHaveText("None");
  await expect(section.locator("dd").first()).not.toContainText("⚠");

  await page.evaluate(() => {
    const mock = (window as any).__mock;
    Object.assign(mock.settings, { language: "ko", resolvedLanguage: "ko" });
    mock.emit("settings://changed", { ...mock.settings });
  });
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  await expect(page.locator("dl dt").first()).toHaveText("지정 안 함");
});
