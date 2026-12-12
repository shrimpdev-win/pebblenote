import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp } from "./mock";

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
 for (const mode of ["light", "dark"] as const) {
  test(`${theme}/${mode}: text tokens on solid surfaces meet 4.5:1`, async ({ page }, testInfo) => {
    // Non-Fluent skins intentionally keep their own palette, including when the
    // OS is dark. Exercise both preferences to catch leaking inherited tokens.
    await page.emulateMedia({ colorScheme: mode });
    await openApp(page, "settings", { theme, mode });
    const measurements = await page.evaluate(() => {
      const read = (token: string) => {
        const el = document.createElement("span");
        el.style.color = `var(${token})`;
        document.body.appendChild(el);
        const value = getComputedStyle(el).color;
        el.remove();
        const channels = value.match(/[\d.]+/g)!.map(Number);
        return [...channels.slice(0, 3), channels[3] ?? 1];
      };
      const light = (rgb: number[]) => rgb.slice(0, 3).map((v) => {
        const n = v / 255;
        return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
      }).reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
      const pairs = [
        ["--text", "--panel-solid"], ["--sub", "--panel-solid"], ["--accent", "--panel-solid"],
        ["--on-accent", "--accent"], ["--danger-text", "--panel-solid"],
        ["--text", "--input-bg"], ["--sub", "--input-bg"],
        ...["yellow", "blue", "pink", "green", "purple", "gray"].flatMap((color) => ["--note-text", "--note-muted", "--note-link"].map((foreground) => [foreground, `--note-${color}`])),
      ];
      const result = pairs.map(([foreground, background]) => {
        const fg = read(foreground), bg = read(background);
        const effective = fg.slice(0, 3).map((n, i) => n * fg[3] + bg[i] * (1 - fg[3]));
        const a = light(effective), b = light(bg);
        return { foreground, background, opaqueBackground: bg[3] === 1, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
      });
      for (const [foreground, background] of [
        ["--accent", "--accent-soft"], ["--text", "--card"], ["--sub", "--card"],
        ["--warn-text", "--warn-bg"], ["--toast-text", "--toast-bg"], ["--toast-action", "--toast-bg"],
      ]) {
        const fg = read(foreground), layer = read(background), panel = read("--panel-solid");
        const bg = layer.slice(0, 3).map((v, i) => v * layer[3] + panel[i] * (1 - layer[3]));
        const a = light(fg), b = light(bg);
        result.push({ foreground, background: `${background} on panel`, opaqueBackground: panel[3] === 1, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) });
      }
      // These assertions cover solid app/note surfaces. User-selected image
      // pixels are tested visually in appearance.spec; their contrast is not
      // represented by a hypothetical opaque shield over the entire editor.
      return result;
    });
    await testInfo.attach(`${theme}-contrast.json`, { body: JSON.stringify(measurements, null, 2), contentType: "application/json" });
    await writeFile(testInfo.outputPath(`${theme}-contrast.json`), JSON.stringify(measurements, null, 2));
    await page.screenshot({ path: testInfo.outputPath(`${theme}-settings.png`), fullPage: true });
    expect(measurements.filter((m) => !m.opaqueBackground || m.ratio < 4.5)).toEqual([]);
  });
 }
}
