import { expect, test, type Page } from "@playwright/test";
import { openAdvancedSettings, openApp } from "./mock";

const SAMPLE_CANDIDATES = {
  running: [
    { exe: "KeePassXC.exe", name: "KeePassXC" },
    { exe: "Code.exe", name: "Visual Studio Code" },
    { exe: "slack.exe", name: "Slack" },
  ],
  recent: [
    { exe: "Discord.exe", name: "Discord" },
    { exe: "Notion.exe", name: "Notion" },
  ],
};

async function openClipboardSection(page: Page) {
  await page.locator("nav button").nth(2).click();
  await expect(page.getByRole("button", { name: "Choose from running apps", exact: true })).toBeVisible();
}

async function setLanguage(page: Page, language: "ko" | "en" | "ja" | "zh-CN" | "zh-TW") {
  await page.evaluate((lang) => {
    const mock = (window as any).__mock;
    Object.assign(mock.settings, { language: lang, resolvedLanguage: lang });
    mock.emit("settings://changed", { ...mock.settings });
  }, language);
  await expect(page.locator("html")).toHaveAttribute("lang", language);
}

test("settings candidate picker loads lazily on button click, supports 1-click add, search, refresh, remove, and focus restoration", async ({ page }, testInfo) => {
  await openApp(page, "settings", {
    settings: { excludedApps: ["KeePassXC.exe"] },
    exclusionCandidates: SAMPLE_CANDIDATES,
  });
  await openClipboardSection(page);

  // Never enumerates apps before the user clicks a picker button.
  expect(await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "list_exclusion_candidates").length,
  )).toBe(0);

  const runningBtn = page.getByRole("button", { name: "Choose from running apps", exact: true });
  const recentBtn = page.getByRole("button", { name: "Choose from recent apps", exact: true });

  await runningBtn.click();
  await expect(runningBtn).toHaveAttribute("aria-expanded", "true");
  const picker = page.getByRole("region", { name: "Running apps", exact: true });
  await expect(picker).toBeVisible();

  const filterInput = picker.getByRole("searchbox", { name: "Filter by app name or .exe", exact: true });
  await expect(filterInput).toBeFocused();
  expect(await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "list_exclusion_candidates").length,
  )).toBe(1);

  // Running candidates show both display name and .exe; already excluded items are marked and disabled.
  const keepassCandidate = picker.getByRole("button", { name: /KeePassXC/ });
  await expect(keepassCandidate).toBeDisabled();
  await expect(keepassCandidate).toContainText("KeePassXC.exe");
  await expect(keepassCandidate).toContainText("Excluded");
  await expect(picker.getByRole("button", { name: /Visual Studio Code/ })).toContainText("Code.exe");
  await expect(picker.getByRole("button", { name: /Discord/ })).toHaveCount(0);

  await picker.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("settings-picker-light.png") });

  // Substring search matches both display name and .exe case-insensitively.
  await filterInput.fill("VISUAL");
  await expect(picker.locator("ul li")).toHaveCount(1);
  await expect(picker.getByRole("button", { name: /Visual Studio Code/ })).toBeVisible();
  await filterInput.fill("SLACK.EXE");
  await expect(picker.locator("ul li")).toHaveCount(1);
  await expect(picker.getByRole("button", { name: /Slack/ })).toBeVisible();
  await filterInput.fill("nonexistent-app");
  await expect(picker.getByText("No results found.", { exact: true })).toBeVisible();
  await picker.getByRole("button", { name: "Clear search", exact: true }).click();
  await expect(filterInput).toHaveValue("");
  await expect(filterInput).toBeFocused();

  // Rapid double-click on a candidate sends only one set_app_exclusion call and prevents duplicates.
  const slackBtn = picker.getByRole("button", { name: /Slack/ });
  await slackBtn.evaluate((el: HTMLButtonElement) => { el.click(); el.click(); });
  await expect(page.getByRole("button", { name: "slack.exe: Remove", exact: true })).toBeVisible();
  await expect(picker.getByRole("button", { name: /Slack/ })).toBeDisabled();
  await expect(picker.getByRole("button", { name: /Slack/ })).toContainText("Excluded");
  await expect(page.locator('aside [aria-live="polite"]')).toHaveText("Saved");
  expect(await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "set_app_exclusion").map((c: any) => c.args),
  )).toEqual([{ exe: "slack.exe", excluded: true }]);
  expect(await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "settings_update"),
  )).toEqual([]);

  // Switching to recent apps displays recent tab without duplicate enumeration and adds with one click.
  await recentBtn.click();
  const recentPicker = page.getByRole("region", { name: "Recently recorded apps", exact: true });
  await expect(recentPicker).toBeVisible();
  expect(await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "list_exclusion_candidates").length,
  )).toBe(1);
  await recentPicker.getByRole("button", { name: /Discord/ }).click();
  await expect(page.getByRole("button", { name: "Discord.exe: Remove", exact: true })).toBeVisible();
  await expect(recentPicker.getByRole("button", { name: /Discord/ })).toBeDisabled();

  // Refresh re-fetches candidates and displays new entries.
  await page.evaluate(() => {
    (window as any).__mock.exclusionCandidates.recent.push({ exe: "Obsidian.exe", name: "Obsidian" });
  });
  await recentPicker.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(recentPicker.getByRole("button", { name: /Obsidian/ })).toBeVisible();
  expect(await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "list_exclusion_candidates").length,
  )).toBe(2);

  // Removing a chip uses atomic set_app_exclusion(excluded: false) and re-enables the candidate.
  await page.getByRole("button", { name: "Discord.exe: Remove", exact: true }).click();
  await expect(page.getByRole("button", { name: "Discord.exe: Remove", exact: true })).toHaveCount(0);
  await expect(recentPicker.getByRole("button", { name: /Discord/ })).toBeEnabled();

  // Escape closes the picker and restores focus to the trigger button that opened it.
  await recentPicker.getByRole("searchbox").focus();
  await page.keyboard.press("Escape");
  await expect(recentPicker).toHaveCount(0);
  await expect(recentBtn).toBeFocused();

  // Dismiss button also restores focus to the trigger button.
  await runningBtn.click();
  const reopened = page.getByRole("region", { name: "Running apps", exact: true });
  await reopened.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(reopened).toHaveCount(0);
  await expect(runningBtn).toBeFocused();
});

test("settings candidate picker ignores stale responses and handles loading, empty, error, and retry states", async ({ page }, testInfo) => {
  await openApp(page, "settings");
  await openClipboardSection(page);

  await page.evaluate(() => {
    (window as any).__mock.listCandidates = "hold";
  });

  const runningBtn = page.getByRole("button", { name: "Choose from running apps", exact: true });
  const recentBtn = page.getByRole("button", { name: "Choose from recent apps", exact: true });

  // Open request #1 (slow), close with Escape, then open request #2 (fast).
  await runningBtn.click();
  const loadingPicker = page.getByRole("region", { name: "Running apps", exact: true });
  await expect(loadingPicker.getByRole("status")).toHaveText("Loading apps…");
  await expect(loadingPicker.getByRole("button", { name: "Refresh", exact: true })).toBeDisabled();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingCandidates.length)).toBe(1);

  await page.keyboard.press("Escape");
  await expect(loadingPicker).toHaveCount(0);
  await expect(runningBtn).toBeFocused();

  await recentBtn.click();
  const recentPicker = page.getByRole("region", { name: "Recently recorded apps", exact: true });
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingCandidates.length)).toBe(2);

  // Resolve request #2 first with fresh data, then resolve stale request #1 with old data.
  await page.evaluate(() => {
    const pending = (window as any).__mock.pendingCandidates;
    pending[1].resolve({ running: [], recent: [{ exe: "FreshApp.exe", name: "Fresh App" }] });
  });
  await expect(recentPicker.getByRole("button", { name: /Fresh App/ })).toBeVisible();

  await page.evaluate(() => {
    const pending = (window as any).__mock.pendingCandidates;
    pending[0].resolve({ running: [], recent: [{ exe: "StaleApp.exe", name: "Stale App" }] });
  });
  await page.waitForTimeout(50);
  await expect(recentPicker.getByRole("button", { name: /Fresh App/ })).toBeVisible();
  await expect(recentPicker.getByRole("button", { name: /Stale App/ })).toHaveCount(0);

  // Empty states for both tabs.
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.listCandidates = "ok";
    mock.exclusionCandidates = { running: [], recent: [] };
  });
  await recentPicker.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(recentPicker.getByText("No recently recorded apps yet.", { exact: true })).toBeVisible();
  await runningBtn.click();
  const emptyRunning = page.getByRole("region", { name: "Running apps", exact: true });
  await expect(emptyRunning.getByText("No running apps found.", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("settings-picker-empty.png") });

  // Failure + retry flow.
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.listCandidates = "fail";
    mock.listCandidatesError = "injected_candidates_read_error";
  });
  await emptyRunning.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(emptyRunning.getByRole("alert")).toContainText("injected_candidates_read_error");
  await page.screenshot({ path: testInfo.outputPath("settings-picker-error.png") });

  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.listCandidates = "ok";
    mock.exclusionCandidates = { running: [{ exe: "Recovered.exe", name: "Recovered App" }], recent: [] };
  });
  await emptyRunning.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(emptyRunning.getByRole("button", { name: /Recovered App/ })).toBeVisible();

  // Candidate write failure does not mark Saved or disable the item; retry succeeds.
  await page.evaluate(() => {
    (window as any).__mock.setAppExclusion = "fail";
  });
  await emptyRunning.getByRole("button", { name: /Recovered App/ }).click();
  await expect(page.getByRole("status").filter({ hasText: "injected_exclusion_write_error" })).toBeVisible();
  await expect(page.locator('aside [aria-live="polite"]')).toHaveText("");
  await expect(emptyRunning.getByRole("button", { name: /Recovered App/ })).toBeEnabled();

  await page.evaluate(() => {
    (window as any).__mock.setAppExclusion = "ok";
  });
  await emptyRunning.getByRole("button", { name: /Recovered App/ }).click();
  await expect(page.getByRole("button", { name: "Recovered.exe: Remove", exact: true })).toBeVisible();
  await expect(page.locator('aside [aria-live="polite"]')).toHaveText("Saved");
});

test("settings browse, manual input, error handling, and cross-window settings://changed stay atomic", async ({ page }) => {
  await openApp(page, "settings", {
    settings: { excludedApps: ["KeePassXC.exe"] },
    exclusionCandidates: SAMPLE_CANDIDATES,
  });
  await openClipboardSection(page);

  const browseBtn = page.getByRole("button", { name: "Browse…", exact: true });
  const input = page.getByRole("textbox", { name: "Excluded apps", exact: true });
  const addBtn = page.getByRole("button", { name: "Add", exact: true });

  // Browse cancel changes nothing and never calls set_app_exclusion.
  await page.evaluate(() => { (window as any).__mock.pickExcludedApp = "cancel"; });
  await browseBtn.click();
  expect(await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "pick_excluded_app").length,
  )).toBe(1);
  expect(await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "set_app_exclusion").length,
  )).toBe(0);
  await expect(page.locator('aside [aria-live="polite"]')).toHaveText("");

  // Browse invalid shortcut target shows error safely without mutating the list.
  await page.evaluate(() => { (window as any).__mock.pickExcludedApp = "fail"; });
  await browseBtn.click();
  await expect(page.getByRole("status")).toContainText("Could not find a local executable (.exe) target for this shortcut.");
  await expect(page.locator('aside [aria-live="polite"]')).toHaveText("");
  expect(await page.evaluate(() => (window as any).__mock.settings.excludedApps)).toEqual(["KeePassXC.exe"]);

  // Browse valid .exe/.lnk target adds atomically via set_app_exclusion.
  await page.evaluate(() => { (window as any).__mock.pickExcludedApp = "ShortcutTarget.exe"; });
  await browseBtn.click();
  await expect(page.getByRole("button", { name: "ShortcutTarget.exe: Remove", exact: true })).toBeVisible();
  await expect(page.locator('aside [aria-live="polite"]')).toHaveText("Saved");

  // Browse already-excluded target reports clearly without duplicating.
  await page.evaluate(() => { (window as any).__mock.pickExcludedApp = "shortcuttarget.exe"; });
  await browseBtn.click();
  await expect(page.getByRole("status")).toContainText("ShortcutTarget.exe is already in the excluded list.");
  expect(await page.evaluate(() => (window as any).__mock.settings.excludedApps)).toEqual(["KeePassXC.exe", "ShortcutTarget.exe"]);

  // Manual input: whitespace-only is ignored; invalid path/reserved name is rejected and retained.
  await input.fill("   ");
  await addBtn.click();
  await input.fill("C:\\Users\\alice\\secret.exe");
  await addBtn.click();
  await expect(page.getByRole("status")).toContainText("Choose or enter a valid executable file (.exe).");
  await expect(input).toHaveValue("C:\\Users\\alice\\secret.exe");

  await input.fill("CON");
  await addBtn.click();
  await expect(page.getByRole("status")).toContainText("Choose or enter a valid executable file (.exe).");
  await expect(input).toHaveValue("CON");

  // Manual input supports omitted extension, outer/inner spaces, and uppercase .EXE.
  await input.fill("  My Custom App  ");
  await addBtn.click();
  await expect(input).toHaveValue("");
  await expect(page.getByRole("button", { name: "My Custom App.exe: Remove", exact: true })).toBeVisible();

  await input.fill("UpperTool.EXE");
  await addBtn.click();
  await expect(input).toHaveValue("");
  await expect(page.getByRole("button", { name: "UpperTool.exe: Remove", exact: true })).toBeVisible();

  // Duplicate manual entry does not duplicate and informs the user.
  await input.fill("my custom app");
  await addBtn.click();
  await expect(input).toHaveValue("");
  await expect(page.getByRole("status")).toContainText("My Custom App.exe is already in the excluded list.");

  // Cross-window settings://changed updates Settings list and picker badges live.
  await page.getByRole("button", { name: "Choose from running apps", exact: true }).click();
  await expect(page.getByRole("button", { name: /Visual Studio Code/ })).toBeEnabled();
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.settings.excludedApps = [...mock.settings.excludedApps, "Code.exe"];
    mock.emit("settings://changed", { ...mock.settings, excludedApps: [...mock.settings.excludedApps] });
  });
  await expect(page.getByRole("button", { name: "Code.exe: Remove", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Visual Studio Code/ })).toBeDisabled();

  // Even if backend gains another window's app before an event arrives, manual add/remove never overwrites it.
  await page.evaluate(() => {
    (window as any).__mock.settings.excludedApps.push("ConcurrentWindow.exe");
  });
  await input.fill("LocalOnly");
  await addBtn.click();
  await expect(page.getByRole("button", { name: "ConcurrentWindow.exe: Remove", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "LocalOnly.exe: Remove", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "UpperTool.exe: Remove", exact: true }).click();
  expect(await page.evaluate(() => (window as any).__mock.settings.excludedApps)).toEqual([
    "KeePassXC.exe",
    "ShortcutTarget.exe",
    "My Custom App.exe",
    "Code.exe",
    "ConcurrentWindow.exe",
    "LocalOnly.exe",
  ]);
  expect(await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "settings_update"),
  )).toEqual([]);

  // A stale settings_update carrying an outdated excludedApps list cannot erase current exclusions.
  const staleResult = await page.evaluate(() =>
    (window as any).__TAURI_INTERNALS__.invoke("settings_update", {
      patch: { retentionDays: 7, excludedApps: ["KeePassXC.exe"] },
    }),
  );
  expect(staleResult.retentionDays).toBe(7);
  expect(staleResult.excludedApps).toEqual([
    "KeePassXC.exe",
    "ShortcutTarget.exe",
    "My Custom App.exe",
    "Code.exe",
    "ConcurrentWindow.exe",
    "LocalOnly.exe",
  ]);
  await expect(page.getByRole("button", { name: "ConcurrentWindow.exe: Remove", exact: true })).toBeVisible();
});

test("flyout right-click and Shift+F10 exclude valid clip apps without deleting clips, pausing capture, or allowing invalid sources", async ({ page }, testInfo) => {
  await openApp(page, "flyout", {
    settings: { language: "ko", resolvedLanguage: "ko", excludedApps: [] },
    clips: [
      { id: 1, preview: "메신저에서 복사한 내용", sourceExe: "Messenger.exe", sourceTitle: "비밀 대화방" },
      { id: 2, preview: "편집기에서 복사한 내용", sourceExe: "Editor.exe" },
      { id: 3, preview: "출처 없음", sourceExe: null },
      { id: 4, preview: "빈 출처", sourceExe: "" },
      { id: 5, preview: "경로 출처", sourceExe: "C:\\Users\\alice\\secret.exe" },
      { id: 6, preview: "인수 포함 출처", sourceExe: "app.exe --secret" },
      { id: 7, preview: "예약어 출처", sourceExe: "CON.exe" },
      { id: 8, preview: "확장자 없음", sourceExe: "notepad" },
    ],
  });
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  await expect(page.getByRole("option")).toHaveCount(8);

  // Right-click valid clip shows exact Korean menu item.
  await page.locator("#clip-1").click({ button: "right" });
  const excludeItem = page.getByRole("menuitem", { name: "이 앱 기록하지 않기", exact: true });
  await expect(excludeItem).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("flyout-menu-ko.png") });

  // Clicking registers immediately via set_app_exclusion and shows retention toast.
  await excludeItem.click();
  const toast = page.getByRole("status");
  await expect(toast).toContainText("Messenger에서 새로 복사한 내용은");
  await expect(toast).toContainText("이제 기록하지 않습니다");
  await expect(toast).toContainText("이전 기록은 그대로 남습니다");
  await page.screenshot({ path: testInfo.outputPath("flyout-toast-ko.png") });

  // Never deletes clips, pauses capture, copies, pastes, or hides flyout.
  await expect(page.getByRole("option")).toHaveCount(8);
  expect(await page.evaluate(() => ({
    excludedApps: (window as any).__mock.settings.excludedApps,
    hidden: (window as any).__mock.hidden,
    forbiddenCalls: (window as any).__mock.calls.filter((c: any) =>
      ["clip_delete", "capture_set_paused", "clip_copy", "clip_paste", "clip_paste_plain", "flyout_hide", "settings_update"].includes(c.cmd),
    ),
  }))).toEqual({
    excludedApps: ["Messenger.exe"],
    hidden: false,
    forbiddenCalls: [],
  });

  // Repeating on an already-excluded app clearly reports already excluded without duplicating.
  await page.locator("#clip-1").click({ button: "right" });
  await page.getByRole("menuitem", { name: "이 앱 기록하지 않기", exact: true }).click();
  await expect(toast).toContainText("이미 기록하지 않을 앱입니다 (Messenger)");
  await expect(toast).toContainText("이전 기록은 그대로 남습니다");
  expect(await page.evaluate(() => (window as any).__mock.settings.excludedApps)).toEqual(["Messenger.exe"]);

  // Shift+F10 keyboard menu: failure must never show success; retry succeeds.
  await page.evaluate(() => { (window as any).__mock.setAppExclusion = "fail"; });
  await page.locator("#clip-2").click();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "이 앱 기록하지 않기", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "이 앱 기록하지 않기", exact: true }).click();
  await expect(toast).toContainText("injected_exclusion_write_error");
  await expect(toast).not.toContainText("이제 기록하지 않습니다");
  expect(await page.evaluate(() => (window as any).__mock.settings.excludedApps)).toEqual(["Messenger.exe"]);

  await page.evaluate(() => { (window as any).__mock.setAppExclusion = "ok"; });
  await page.locator("#clip-2").click();
  await page.keyboard.press("Shift+F10");
  await page.getByRole("menuitem", { name: "이 앱 기록하지 않기", exact: true }).click();
  await expect(toast).toContainText("Editor에서");
  await expect(toast).toContainText("이제 기록하지 않습니다");
  expect(await page.evaluate(() => (window as any).__mock.settings.excludedApps)).toEqual(["Messenger.exe", "Editor.exe"]);

  // Unknown, empty, path, malformed, reserved, and non-.exe sources never offer exclusion.
  for (const id of [3, 4, 5, 6, 7, 8]) {
    await page.locator(`#clip-${id}`).click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "이 앱 기록하지 않기", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
  }
  expect(await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "set_app_exclusion").map((c: any) => c.args),
  )).toEqual([
    { exe: "Messenger.exe", excluded: true },
    { exe: "Messenger.exe", excluded: true },
    { exe: "Editor.exe", excluded: true },
    { exe: "Editor.exe", excluded: true },
  ]);

  // Cross-window settings://changed removing Messenger.exe updates flyout state so re-adding treats it as new.
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.settings.excludedApps = ["Editor.exe"];
    mock.emit("settings://changed", { ...mock.settings, excludedApps: ["Editor.exe"] });
  });
  await page.locator("#clip-1").click({ button: "right" });
  await page.getByRole("menuitem", { name: "이 앱 기록하지 않기", exact: true }).click();
  await expect(toast).toContainText("Messenger에서 새로 복사한 내용은 이제 기록하지 않습니다");
});

test("all five languages render localized exclusion controls and flyout menu labels", async ({ page }) => {
  const locales = [
    {
      lang: "ko" as const,
      running: "실행 중인 앱에서 선택",
      recent: "최근 기록된 앱에서 선택",
      browse: "찾아보기…",
      menu: "이 앱 기록하지 않기",
      badge: "제외됨",
      policyReason: "제외 앱 목록을 확인할 수 없어 안전을 위해 건너뜀",
    },
    {
      lang: "en" as const,
      running: "Choose from running apps",
      recent: "Choose from recent apps",
      browse: "Browse…",
      menu: "Exclude this app",
      badge: "Excluded",
      policyReason: "Skipped for safety: the excluded apps policy could not be read",
    },
    {
      lang: "ja" as const,
      running: "実行中のアプリから選択",
      recent: "最近記録されたアプリから選択",
      browse: "参照…",
      menu: "このアプリを記録しない",
      badge: "除外済み",
      policyReason: "除外アプリの設定を確認できなかったため、安全のためスキップ",
    },
    {
      lang: "zh-CN" as const,
      running: "从正在运行的应用中选择",
      recent: "从最近记录的应用中选择",
      browse: "浏览…",
      menu: "不记录此应用",
      badge: "已排除",
      policyReason: "无法读取排除应用策略，为安全起见已跳过",
    },
    {
      lang: "zh-TW" as const,
      running: "從執行中的應用程式選擇",
      recent: "從最近記錄的應用程式選擇",
      browse: "瀏覽…",
      menu: "不記錄此應用程式",
      badge: "已排除",
      policyReason: "無法讀取排除應用程式原則，為安全起見已略過",
    },
  ];

  await openApp(page, "settings", {
    settings: { excludedApps: ["KeePassXC.exe"] },
    exclusionCandidates: SAMPLE_CANDIDATES,
  });
  await openClipboardSection(page);
  await openAdvancedSettings(page);
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    mock.health.lastErrorCode = "privacy_policy_unavailable";
    mock.emit("capture://health", { ...mock.health });
  });

  for (const locale of locales) {
    await setLanguage(page, locale.lang);
    const runBtn = page.getByRole("button", { name: locale.running, exact: true });
    await expect(runBtn).toBeVisible();
    await expect(page.getByRole("button", { name: locale.recent, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: locale.browse, exact: true })).toBeVisible();
    if ((await runBtn.getAttribute("aria-expanded")) !== "true") await runBtn.click();
    await expect(page.getByRole("region").getByRole("button", { name: /KeePassXC/ })).toContainText(locale.badge);
    await expect(page.locator("main")).toContainText(locale.policyReason);
    await expect(page.locator("main")).not.toContainText("privacy_policy_unavailable");
  }

  const flyout = await page.context().newPage();
  await openApp(flyout, "flyout", {
    clips: [{ id: 1, preview: "Sample clip", sourceExe: "SampleApp.exe" }],
  });
  for (const locale of locales) {
    await setLanguage(flyout, locale.lang);
    await flyout.locator("#clip-1").click({ button: "right" });
    await expect(flyout.getByRole("menuitem", { name: locale.menu, exact: true })).toBeVisible();
    await flyout.keyboard.press("Escape");
  }
  await flyout.close();
});

test("dark mode, narrow window, and very long names stay clipped with ellipsis, scrollable, and free of horizontal overflow", async ({ page }, testInfo) => {
  const longName = "VeryLongEnterprisePasswordVaultApplicationNameWithoutSpacesForOverflowVerification";
  const longExe = `${"LongExecutableNameSegment".repeat(5)}.exe`;
  const running = [
    { exe: longExe, name: longName },
    ...Array.from({ length: 10 }, (_, index) => ({
      exe: `SampleApp${index + 1}.exe`,
      name: `Sample Application ${index + 1}`,
    })),
  ];

  await page.setViewportSize({ width: 448, height: 392 });
  await page.emulateMedia({ colorScheme: "dark" });
  await openApp(page, "settings", {
    theme: "fluent",
    mode: "dark",
    fontSize: 20,
    settings: { excludedApps: [longExe] },
    exclusionCandidates: { running, recent: [] },
  });
  await setLanguage(page, "ko");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.locator("nav button").nth(2).click();
  await page.getByRole("button", { name: "실행 중인 앱에서 선택", exact: true }).click();
  const picker = page.getByRole("region", { name: "실행 중인 앱", exact: true });
  await expect(picker).toBeVisible();
  await picker.scrollIntoViewIfNeeded();

  const metrics = await page.evaluate(() => {
    const main = document.querySelector("main")!;
    const region = document.querySelector<HTMLElement>('[role="region"]')!;
    const list = region.querySelector<HTMLElement>("ul")!;
    const firstBtn = list.querySelector<HTMLElement>("button")!;
    const nameEl = firstBtn.querySelector<HTMLElement>('[class*="candidateName"]')!;
    const exeEl = firstBtn.querySelector<HTMLElement>('[class*="candidateExe"]')!;
    return {
      mainOverflow: main.scrollWidth - main.clientWidth,
      regionOverflow: region.scrollWidth - region.clientWidth,
      listScrollable: list.scrollHeight > list.clientHeight,
      btnOverflow: firstBtn.scrollWidth - firstBtn.clientWidth,
      nameEllipsis: getComputedStyle(nameEl).textOverflow,
      exeEllipsis: getComputedStyle(exeEl).textOverflow,
      nameTruncated: nameEl.scrollWidth > nameEl.clientWidth,
      exeTruncated: exeEl.scrollWidth > exeEl.clientWidth,
    };
  });

  expect(metrics.mainOverflow).toBeLessThanOrEqual(1);
  expect(metrics.regionOverflow).toBeLessThanOrEqual(1);
  expect(metrics.btnOverflow).toBeLessThanOrEqual(1);
  expect(metrics.listScrollable).toBe(true);
  expect(metrics.nameEllipsis).toBe("ellipsis");
  expect(metrics.exeEllipsis).toBe("ellipsis");
  expect(metrics.nameTruncated).toBe(true);
  expect(metrics.exeTruncated).toBe(true);

  await page.screenshot({ path: testInfo.outputPath("settings-picker-dark-narrow-ko.png") });

  // Verify dark-mode text/badge contrast ratios meet WCAG AA (>= 4.5:1).
  const contrast = await page.evaluate(() => {
    const parse = (color: string) => {
      const m = color.match(/[\d.]+/g)!.map(Number);
      return [m[0], m[1], m[2], m[3] ?? 1];
    };
    const over = (fg: number[], bg: number[]) =>
      [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3]));
    const lum = (rgb: number[]) =>
      rgb.slice(0, 3).map((v) => {
        const n = v / 255;
        return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
      }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (fg: number[], bg: number[]) => {
      const a = lum(over(fg, bg));
      const b = lum(bg);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };
    const region = document.querySelector<HTMLElement>('[role="region"]')!;
    const panelBg = parse(getComputedStyle(region).backgroundColor);
    const enabledBtn = [...region.querySelectorAll<HTMLButtonElement>("ul button")].find((b) => !b.disabled)!;
    const btnBg = parse(getComputedStyle(enabledBtn).backgroundColor);
    const nameFg = parse(getComputedStyle(enabledBtn.querySelector('[class*="candidateName"]')!).color);
    const exeFg = parse(getComputedStyle(enabledBtn.querySelector('[class*="candidateExe"]')!).color);
    const actionFg = parse(getComputedStyle(enabledBtn.querySelector('[class*="candidateAction"]')!).color);
    const badge = region.querySelector<HTMLElement>('[class*="candidateBadge"]')!;
    const badgeFg = parse(getComputedStyle(badge).color);
    const badgeStyle = getComputedStyle(badge);
    const gradientColors = badgeStyle.backgroundImage.match(/rgba?\([^)]+\)/g) ?? [];
    const badgeBg = gradientColors.length >= 1 ? over(parse(gradientColors[0]), panelBg) : panelBg;
    return {
      name: ratio(nameFg, btnBg),
      exe: ratio(exeFg, btnBg),
      action: ratio(actionFg, btnBg),
      badge: ratio(badgeFg, badgeBg),
    };
  });
  expect(contrast.name).toBeGreaterThanOrEqual(4.5);
  expect(contrast.exe).toBeGreaterThanOrEqual(4.5);
  expect(contrast.action).toBeGreaterThanOrEqual(4.5);
  expect(contrast.badge).toBeGreaterThanOrEqual(4.5);

  // Narrow dark Korean flyout with very long executable name in toast.
  const flyout = await page.context().newPage();
  await flyout.setViewportSize({ width: 396, height: 616 });
  await flyout.emulateMedia({ colorScheme: "dark" });
  await openApp(flyout, "flyout", {
    theme: "fluent",
    mode: "dark",
    fontSize: 20,
    settings: { language: "ko", resolvedLanguage: "ko", excludedApps: [] },
    clips: [{ id: 1, preview: "테스트 클립", sourceExe: longExe }],
  });
  await flyout.locator("#clip-1").click();
  await flyout.keyboard.press("Shift+F10");
  await flyout.getByRole("menuitem", { name: "이 앱 기록하지 않기", exact: true }).click();
  const toast = flyout.getByRole("status");
  await expect(toast).toContainText(longExe.replace(/\.exe$/, ""));

  const toastBox = await toast.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      overflow: el.scrollWidth - el.clientWidth,
      viewportWidth: innerWidth,
    };
  });
  expect(toastBox.left).toBeGreaterThanOrEqual(0);
  expect(toastBox.right).toBeLessThanOrEqual(toastBox.viewportWidth + 1);
  expect(toastBox.overflow).toBeLessThanOrEqual(1);

  await flyout.screenshot({ path: testInfo.outputPath("flyout-dark-narrow-ko.png") });
  await flyout.close();
});

test("settings and flyout support valid special-character exe names, Unicode deduplication, and removing legacy malformed entries", async ({ page }) => {
  await openApp(page, "settings", {
    settings: {
      excludedApps: ["KeePassXC.exe", "C:\\Legacy\\old.exe", "notepad", "  ÜApp.EXE  "],
    },
    exclusionCandidates: {
      running: [
        { exe: "AT&T Connect.exe", name: "AT&T Connect" },
        { exe: "Tom's Notes - Beta (x64).exe", name: "Tom's Notes - Beta" },
      ],
      recent: [
        { exe: "한글 앱 - 도우미.exe", name: "한글 앱 - 도우미" },
      ],
    },
  });
  await openClipboardSection(page);

  // Legacy malformed entries can be deleted from Settings, while re-adding them stays rejected.
  await page.getByRole("button", { name: "C:\\Legacy\\old.exe: Remove", exact: true }).click();
  await expect(page.getByRole("button", { name: "C:\\Legacy\\old.exe: Remove", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "notepad: Remove", exact: true }).click();
  await expect(page.getByRole("button", { name: "notepad: Remove", exact: true })).toHaveCount(0);

  // Valid Windows filenames with &, ', -, parentheses, and Korean can be selected from running/recent pickers.
  await page.getByRole("button", { name: "Choose from running apps", exact: true }).click();
  const picker = page.getByRole("region", { name: "Running apps", exact: true });
  await picker.getByRole("button", { name: /AT&T Connect/ }).click();
  await expect(page.getByRole("button", { name: "AT&T Connect.exe: Remove", exact: true })).toBeVisible();
  await picker.getByRole("button", { name: /Tom's Notes - Beta/ }).click();
  await expect(page.getByRole("button", { name: "Tom's Notes - Beta (x64).exe: Remove", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Choose from recent apps", exact: true }).click();
  const recentPicker = page.getByRole("region", { name: "Recently recorded apps", exact: true });
  await recentPicker.getByRole("button", { name: /한글 앱 - 도우미/ }).click();
  await expect(page.getByRole("button", { name: "한글 앱 - 도우미.exe: Remove", exact: true })).toBeVisible();

  // Unicode case-duplicate manual entry is recognized as already excluded.
  const input = page.getByRole("textbox", { name: "Excluded apps", exact: true });
  await input.fill("üapp.exe");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("already in the excluded list");

  // Flyout right-click accepts valid special-character exe names.
  const flyout = await page.context().newPage();
  await openApp(flyout, "flyout", {
    settings: { language: "ko", resolvedLanguage: "ko", excludedApps: [] },
    clips: [{ id: 1, preview: "특수문자 앱 클립", sourceExe: "R&D's Tool - v2 (x64).exe" }],
  });
  await flyout.locator("#clip-1").click({ button: "right" });
  await flyout.getByRole("menuitem", { name: "이 앱 기록하지 않기", exact: true }).click();
  await expect(flyout.getByRole("status")).toContainText("R&D's Tool - v2 (x64)에서");
  await flyout.close();
});
