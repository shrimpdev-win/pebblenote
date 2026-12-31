import { expect, test, type Locator, type Page } from "@playwright/test";
import { applyToExisting, openApp } from "./mock";

type Command = "shortcut_set" | "shortcut_reset" | "shortcuts_suspend" | "shortcuts_resume";
const recorder = (page: Page, label = "Open the clipboard window") => page.getByRole("button", { name: new RegExp(`^${label} `) }).filter({ has: page.locator("kbd") }).or(page.getByRole("button", { name: `${label} Press a new shortcut… (Esc to cancel)`, exact: true }));
const reset = (page: Page, label = "Open the clipboard window") => page.getByRole("button", { name: `${label}: Default`, exact: true });
const commands = (page: Page) => page.evaluate(() => (window as any).__shortcutTest.calls);

async function prepare(page: Page) {
  await openApp(page, "settings");
  await page.evaluate(() => {
    const target = window as any, original = target.__TAURI_INTERNALS__.invoke;
    const defaults = { flyout: "Ctrl+Shift+V", newNote: "Ctrl+Shift+M", toggleNotes: "Ctrl+Shift+H" };
    const state = target.__shortcutTest = {
      values: { ...defaults }, modes: {} as Record<string, string>, calls: [] as any[], events: [] as any[],
      pending: [] as { cmd: string; resolve: () => void; reject: (error: Error) => void }[],
      release(cmd: string) {
        const index = state.pending.findIndex((entry: any) => entry.cmd === cmd);
        if (index < 0) throw new Error(`No pending ${cmd}`);
        state.pending.splice(index, 1)[0].resolve();
      },
    };
    target.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any = {}) => {
      if (!["shortcut_set", "shortcut_reset", "shortcuts_suspend", "shortcuts_resume"].includes(cmd)) return original(cmd, args);
      state.calls.push({ cmd, args });
      target.__mock.calls.push({ cmd, args });
      state.events.push(`${cmd}:called`);
      try {
        if (state.modes[cmd] === "hold") await new Promise<void>((resolve, reject) => state.pending.push({ cmd, resolve, reject }));
        if (state.modes[cmd] === "fail") throw new Error(`injected_${cmd}_error`);
        let value;
        if (cmd === "shortcut_set") value = state.values[args.action as keyof typeof defaults] = args.accelerator;
        if (cmd === "shortcut_reset") value = state.values[args.action as keyof typeof defaults] = defaults[args.action as keyof typeof defaults];
        state.events.push(`${cmd}:resolved`);
        return value;
      } catch (error) {
        state.events.push(`${cmd}:rejected`);
        throw error;
      }
    };
  });
  await page.getByRole("button", { name: "Shortcuts", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Shortcuts", exact: true })).toBeVisible();
}

async function mode(page: Page, cmd: Command, value: "hold" | "fail" | "ok") {
  await page.evaluate(({ cmd, value }) => { (window as any).__shortcutTest.modes[cmd] = value; }, { cmd, value });
}
async function release(page: Page, cmd: Command) {
  await page.evaluate((cmd) => (window as any).__shortcutTest.release(cmd), cmd);
}
async function pending(page: Page, cmd: Command) {
  await expect.poll(() => page.evaluate((cmd) => (window as any).__shortcutTest.pending.filter((entry: any) => entry.cmd === cmd).length, cmd)).toBe(1);
}
async function count(page: Page, cmd: Command) {
  return page.evaluate((cmd) => (window as any).__shortcutTest.calls.filter((entry: any) => entry.cmd === cmd).length, cmd);
}
async function clickEvenWhenDisabled(page: Page, button: Locator) {
  const bounds = await button.boundingBox();
  if (!bounds) throw new Error("Expected a displayed shortcut button");
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
}
async function startRecording(page: Page) {
  await recorder(page).click();
  await expect(recorder(page)).toHaveAttribute("aria-pressed", "true");
  await expect(recorder(page)).toBeEnabled();
}
async function savedValue(page: Page, expected: string) {
  await expect.poll(() => recorder(page).locator("kbd").allTextContents()).toEqual(expected.split("+"));
}

test("failed default reset preserves the previous shortcut, exposes the error and permits retry", async ({ page }) => {
  await prepare(page);
  await startRecording(page);
  await page.keyboard.press("Control+Alt+k");
  await savedValue(page, "Ctrl+Alt+K");
  await expect(reset(page)).toBeEnabled();
  await mode(page, "shortcut_reset", "fail");
  await reset(page).click();
  await expect(page.getByRole("alert")).toContainText("injected_shortcut_reset_error");
  await savedValue(page, "Ctrl+Alt+K");
  expect(await page.evaluate(() => (window as any).__shortcutTest.values.flyout)).toBe("Ctrl+Alt+K");
  await mode(page, "shortcut_reset", "ok");
  await reset(page).click();
  await savedValue(page, "Ctrl+Shift+V");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await count(page, "shortcut_reset")).toBe(2);
});

test("a delayed reset blocks repeated and other-row requests, including leaving and re-entering the tab", async ({ page }) => {
  await prepare(page);
  await mode(page, "shortcut_reset", "hold");
  await reset(page).click();
  await pending(page, "shortcut_reset");
  for (const button of [reset(page), recorder(page), reset(page, "New note"), recorder(page, "New note")]) {
    await expect(button).toBeDisabled();
    await clickEvenWhenDisabled(page, button);
  }
  await page.getByRole("button", { name: "Display & text", exact: true }).click();
  await page.getByRole("button", { name: "Shortcuts", exact: true }).click();
  await expect(reset(page, "New note")).toBeDisabled();
  await clickEvenWhenDisabled(page, reset(page, "New note"));
  expect(await commands(page)).toEqual([{ cmd: "shortcut_reset", args: { action: "flyout" } }]);
  await release(page, "shortcut_reset");
  await expect(reset(page, "New note")).toBeEnabled();
  await mode(page, "shortcut_reset", "ok");
  await reset(page, "New note").click();
  expect(await commands(page)).toEqual([{ cmd: "shortcut_reset", args: { action: "flyout" } }, { cmd: "shortcut_reset", args: { action: "newNote" } }]);
});

test("recording does not save a shortcut before native suspension completes", async ({ page }) => {
  await prepare(page);
  await mode(page, "shortcuts_suspend", "hold");
  await recorder(page).click();
  await pending(page, "shortcuts_suspend");
  await expect(recorder(page)).toBeDisabled();
  await page.keyboard.press("Control+Alt+k");
  expect(await count(page, "shortcut_set")).toBe(0);
  expect(await count(page, "shortcuts_resume")).toBe(0);
  await release(page, "shortcuts_suspend");
  await expect(recorder(page)).toBeEnabled();
  await page.keyboard.press("Control+Alt+j");
  await savedValue(page, "Ctrl+Alt+J");
  await expect(reset(page)).toBeEnabled();
  const calls = await commands(page);
  expect(calls.map((call: any) => call.cmd)).toEqual(["shortcuts_suspend", "shortcut_set", "shortcuts_resume"]);
  expect(calls[1].args).toEqual({ action: "flyout", accelerator: "Ctrl+Alt+J" });
});

test("suspension failure still resumes and retains both suspension and cleanup errors", async ({ page }) => {
  await prepare(page);
  await mode(page, "shortcuts_suspend", "fail");
  await mode(page, "shortcuts_resume", "fail");
  await recorder(page).click();
  await expect(page.getByRole("alert")).toContainText("injected_shortcuts_suspend_error");
  await expect(page.getByRole("alert")).toContainText("injected_shortcuts_resume_error");
  await expect(reset(page)).toBeEnabled();
  await expect(recorder(page)).toHaveAttribute("aria-pressed", "false");
  await savedValue(page, "Ctrl+Shift+V");
  expect((await commands(page)).map((call: any) => call.cmd)).toEqual(["shortcuts_suspend", "shortcuts_resume"]);
});

test("recorded shortcut save failure resumes before unlocking and retains the old value for retry", async ({ page }) => {
  await prepare(page);
  await mode(page, "shortcut_set", "fail");
  await mode(page, "shortcuts_resume", "hold");
  await startRecording(page);
  await page.keyboard.press("Control+Alt+k");
  await pending(page, "shortcuts_resume");
  await expect(page.getByRole("alert")).toContainText("injected_shortcut_set_error");
  await expect(reset(page)).toBeDisabled();
  await expect(reset(page, "New note")).toBeDisabled();
  await savedValue(page, "Ctrl+Shift+V");
  await release(page, "shortcuts_resume");
  await expect(reset(page)).toBeEnabled();
  await expect(page.getByRole("alert")).toContainText("injected_shortcut_set_error");
  await mode(page, "shortcut_set", "ok");
  await mode(page, "shortcuts_resume", "ok");
  await startRecording(page);
  await page.keyboard.press("Control+Alt+j");
  await savedValue(page, "Ctrl+Alt+J");
  await expect(reset(page)).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await count(page, "shortcuts_resume")).toBe(2);
});

test("resume failure remains visible after a successful save and a later retry can recover", async ({ page }) => {
  await prepare(page);
  await mode(page, "shortcuts_resume", "fail");
  await startRecording(page);
  await page.keyboard.press("Control+Alt+k");
  await savedValue(page, "Ctrl+Alt+K");
  await expect(page.getByRole("alert")).toContainText("injected_shortcuts_resume_error");
  await expect(reset(page)).toBeEnabled();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("alert")).toContainText("injected_shortcuts_resume_error");
  await mode(page, "shortcuts_resume", "ok");
  await startRecording(page);
  await page.keyboard.press("Escape");
  await expect(reset(page)).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await savedValue(page, "Ctrl+Alt+K");
  expect(await count(page, "shortcut_set")).toBe(1);
  expect(await count(page, "shortcuts_resume")).toBe(2);
});

test("leaving during a pending save waits for save then resume and keeps re-entered rows locked until cleanup ends", async ({ page }) => {
  await prepare(page);
  await mode(page, "shortcut_set", "hold");
  await mode(page, "shortcuts_resume", "hold");
  await startRecording(page);
  await page.keyboard.press("Control+Alt+k");
  await pending(page, "shortcut_set");
  await page.getByRole("button", { name: "Display & text", exact: true }).click();
  expect(await count(page, "shortcuts_resume")).toBe(0);
  await page.getByRole("button", { name: "Shortcuts", exact: true }).click();
  await expect(recorder(page)).toBeDisabled();
  await expect(reset(page, "New note")).toBeDisabled();
  await clickEvenWhenDisabled(page, reset(page, "New note"));
  expect(await count(page, "shortcut_reset")).toBe(0);
  await release(page, "shortcut_set");
  await pending(page, "shortcuts_resume");
  await savedValue(page, "Ctrl+Alt+K");
  await expect(reset(page, "New note")).toBeDisabled();
  expect(await page.evaluate(() => (window as any).__shortcutTest.events)).toEqual([
    "shortcuts_suspend:called", "shortcuts_suspend:resolved", "shortcut_set:called", "shortcut_set:resolved", "shortcuts_resume:called",
  ]);
  await release(page, "shortcuts_resume");
  await expect(reset(page, "New note")).toBeEnabled();
  await reset(page, "New note").click();
  expect(await count(page, "shortcut_reset")).toBe(1);
  expect(await count(page, "shortcuts_resume")).toBe(1);
});

test("save and resume errors after leaving the tab survive an older success timer and permit a later retry", async ({ page }) => {
  await prepare(page);
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await applyToExisting(page, ["Color"]);
  await expect(page.getByRole("status")).toContainText("Applied to 1 note");
  await page.getByRole("button", { name: "Shortcuts", exact: true }).click();
  await mode(page, "shortcut_set", "hold");
  await mode(page, "shortcuts_resume", "hold");
  await startRecording(page);
  await page.keyboard.press("Control+Alt+k");
  await pending(page, "shortcut_set");
  await page.getByRole("button", { name: "Display & text", exact: true }).click();
  expect(await count(page, "shortcuts_resume")).toBe(0);

  // Reject only after the recorder unmounts, then keep cleanup pending while re-entering.
  await mode(page, "shortcut_set", "fail");
  await release(page, "shortcut_set");
  await pending(page, "shortcuts_resume");
  const notice = page.getByRole("status").filter({ hasText: "injected_shortcut_set_error" });
  await expect(notice).toBeVisible();
  await expect(notice).not.toContainText("injected_shortcuts_resume_error");
  await page.getByRole("button", { name: "Shortcuts", exact: true }).click();
  await expect(recorder(page)).toBeDisabled();
  await expect(reset(page, "New note")).toBeDisabled();
  await savedValue(page, "Ctrl+Shift+V");

  await mode(page, "shortcuts_resume", "fail");
  await release(page, "shortcuts_resume");
  await expect(notice).toContainText("injected_shortcuts_resume_error");
  await expect(reset(page)).toBeEnabled();
  await expect(reset(page, "New note")).toBeEnabled();
  expect(await page.evaluate(() => (window as any).__shortcutTest.events)).toEqual([
    "shortcuts_suspend:called", "shortcuts_suspend:resolved", "shortcut_set:called", "shortcut_set:rejected", "shortcuts_resume:called", "shortcuts_resume:rejected",
  ]);
  // The older successful apply schedules a four-second notice dismissal. Background
  // shortcut failures must cancel that timer instead of vanishing at its deadline.
  await page.clock.runFor(4100);
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("injected_shortcut_set_error");
  await expect(notice).toContainText("injected_shortcuts_resume_error");
  await page.getByRole("button", { name: "Display & text", exact: true }).click();
  await expect(notice).toContainText("injected_shortcut_set_error");
  await expect(notice).toContainText("injected_shortcuts_resume_error");
  await page.getByRole("button", { name: "Shortcuts", exact: true }).click();

  await mode(page, "shortcut_set", "ok");
  await mode(page, "shortcuts_resume", "ok");
  await startRecording(page);
  await page.keyboard.press("Control+Alt+j");
  await savedValue(page, "Ctrl+Alt+J");
  await expect(reset(page)).toBeEnabled();
  expect(await count(page, "shortcut_set")).toBe(2);
  expect(await count(page, "shortcuts_resume")).toBe(2);
});
