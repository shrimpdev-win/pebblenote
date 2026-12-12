import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

for (const mode of ["light", "dark"] as const) {
  test(`${mode}: initial settings failure remains readable and reload retries it`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.emulateMedia({ colorScheme: mode });
    await page.addInitScript(() => {
      if (sessionStorage.getItem("settings-recovery") === "retry") return;
      const target = window as any;
      const wrap = (value: any) => {
        const invoke = value.invoke.bind(value);
        value.invoke = (cmd: string, args: any) => cmd === "settings_get_all"
          ? Promise.reject(new Error("injected_initial_settings_failure")) : invoke(cmd, args);
        return value;
      };
      let internal = target.__TAURI_INTERNALS__;
      if (internal) internal = wrap(internal);
      Object.defineProperty(target, "__TAURI_INTERNALS__", {
        configurable: true, get: () => internal, set: (value) => { internal = wrap(value); },
      });
    });
    await openApp(page, "settings", { mode, waitForView: false });
    const error = page.getByRole("alert");
    await expect(error).toContainText("injected_initial_settings_failure");
    const contrast = await error.evaluate((element) => {
      const style = getComputedStyle(element);
      const rgb = (value: string) => value.match(/[\d.]+/g)!.map(Number);
      const light = (channels: number[]) => channels.slice(0, 3).map((channel) => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      }).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
      const foreground = rgb(style.color), background = rgb(style.backgroundColor);
      const a = light(foreground), b = light(background);
      return { color: style.color, background: style.backgroundColor, opaque: (background[3] ?? 1) === 1,
        ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), height: element.getBoundingClientRect().height, viewportHeight: innerHeight };
    });
    expect(contrast.opaque).toBe(true);
    expect(contrast.ratio).toBeGreaterThanOrEqual(4.5);
    expect(contrast.height).toBeGreaterThanOrEqual(contrast.viewportHeight);
    await page.screenshot({ path: testInfo.outputPath(`settings-initial-error-${mode}.png`) });
    await page.evaluate(() => sessionStorage.setItem("settings-recovery", "retry"));
    await error.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Display & text", exact: true })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}
