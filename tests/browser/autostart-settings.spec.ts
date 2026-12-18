import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

const startup = (page: import("@playwright/test").Page) => page.getByRole("switch", { name: "Start with Windows" });
// Note preferences have their own section; the startup row stays in Display & text.
async function expectNotePreferencesUsable(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await expect(page.getByRole("switch", { name: "Always show note titles" })).toBeEnabled();
  await page.getByRole("button", { name: "Display & text", exact: true }).click();
}

test("unknown startup state leaves theme and note preferences usable", async ({ page }) => {
  await openApp(page, "settings", { settings: { autostart: null, autostartError: "unavailable", autostartRevision: 1 } });
  await expect(page.getByText("Status unknown", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Other settings remain available");
  await expect(startup(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Paper Desk — analog paper", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-skin", "paper");
  await expectNotePreferencesUsable(page);
  await page.getByRole("button", { name: "Check status", exact: true }).click();
  await expect(page.getByText("Status unknown", { exact: true })).toBeVisible();
});

test("pending OS mutation disables only startup controls and policy errors preserve readback", async ({ page }) => {
  await openApp(page, "settings");
  await page.evaluate(() => {
    const w = window as any, original = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => {
      if (cmd === "autostart_set") {
        w.__mock.calls.push({ cmd, args });
        return new Promise((resolve) => { w.__finishStartup = resolve; });
      }
      return original(cmd, args);
    };
  });
  await startup(page).click();
  await expect(startup(page)).toBeDisabled();
  await page.getByRole("button", { name: "Paper Desk — analog paper", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-skin", "paper");
  await page.evaluate(() => (window as any).__finishStartup({ autostart: false, autostartError: "policy", autostartBusy: false, autostartRevision: 2 }));
  await expect(startup(page)).not.toBeChecked();
  await expect(page.getByRole("alert")).toContainText("Windows policy");
  await expect(page.locator("html")).toHaveAttribute("data-skin", "paper");
});

test("timeout shows unknown result and late readback wins over stale settings and responses", async ({ page }) => {
  await openApp(page, "settings");
  await page.evaluate(() => {
    const w = window as any, original = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd === "autostart_set"
      ? Promise.resolve({ autostart: null, autostartError: "timeout", autostartBusy: true, autostartRevision: 2 })
      : original(cmd, args);
  });
  await startup(page).click();
  await expect(page.getByRole("alert")).toContainText("result is unknown");
  await expect(startup(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Check status", exact: true })).toBeEnabled();
  await expectNotePreferencesUsable(page);
  await page.evaluate(() => {
    const m = (window as any).__mock;
    m.emit("autostart://changed", { autostart: true, autostartError: null, autostartBusy: false, autostartRevision: 3 });
    m.emit("settings://changed", { ...m.settings, autostart: false, autostartRevision: 1, fontSize: 14 });
    m.emit("autostart://changed", { autostart: null, autostartError: "timeout", autostartBusy: true, autostartRevision: 2 });
  });
  await expect(startup(page)).toBeChecked();
  await expect(startup(page)).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("startup has its own API and NSIS-style success can be toggled in both directions", async ({ page }) => {
  await openApp(page, "settings");
  await startup(page).click();
  await expect(startup(page)).toBeChecked();
  await startup(page).click();
  await expect(startup(page)).not.toBeChecked();
  const calls = await page.evaluate(() => (window as any).__mock.calls);
  expect(calls.filter((c: any) => c.cmd === "autostart_set").map((c: any) => c.args.enabled)).toEqual([true, false]);
  expect(calls.filter((c: any) => c.cmd === "settings_update")).toEqual([]);
});

for (const [language, message] of [
  ["ko", "상태를 확인할 수 없음"], ["ja", "状態を確認できません"], ["zh-CN", "状态未知"], ["zh-TW", "狀態未知"],
]) {
  test(`startup unknown/error state is translated in ${language}`, async ({ page }) => {
    await openApp(page, "settings", { settings: { autostart: null, autostartError: "unavailable", autostartRevision: 1 } });
    await page.evaluate((language) => {
      const mock = (window as any).__mock;
      Object.assign(mock.settings, { language, resolvedLanguage: language });
      mock.emit("settings://changed", { ...mock.settings });
    }, language);
    await expect(page.getByText(message, { exact: true })).toBeVisible();
    await expect(page.getByRole("alert")).not.toContainText("Could not read Windows startup status");
  });
}

for (const [language, hint] of [
  ["en", "Starts in the system tray on sign-in and automatically restores open sticky notes."],
  ["ko", "로그인하면 트레이에서 대기하고, 열어 둔 메모를 자동으로 복원합니다."],
  ["ja", "サインイン時にタスクトレイで待機し、開いていた付箋を自動で復元します。"],
  ["zh-CN", "登录时在系统托盘中待命，并自动恢复已打开的便笺。"],
  ["zh-TW", "登入時在系統匣中待命，並自動還原已開啟的便利貼。"],
]) {
  test(`startup hint explains tray standby and automatic note restore in ${language}`, async ({ page }) => {
    await openApp(page, "settings");
    await page.evaluate((language) => {
      const mock = (window as any).__mock;
      Object.assign(mock.settings, { language, resolvedLanguage: language });
      mock.emit("settings://changed", { ...mock.settings });
    }, language);
    await expect(page.getByText(hint, { exact: true })).toBeVisible();
  });
}
