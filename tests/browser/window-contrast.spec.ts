import { expect, test, type Locator, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openApp } from "./mock";

// axe cannot resolve gradient backgrounds. Ask Chromium to paint the actual
// window background and optional foreground surface, then inspect every pixel.
// Extending a small control's surface across the window covers the worst point
// of the gradient regardless of where responsive navigation places that control.
async function paintedContrast(page: Page, name: string, labels: Locator[], surface?: Locator | Locator[]) {
  const foregrounds = await Promise.all(labels.map((label) => label.evaluate((el) => ({
    text: el.textContent?.trim(), color: getComputedStyle(el).color,
  }))));
  const surfaces = surface ? Array.isArray(surface) ? surface : [surface] : [];
  const surfaceBackgrounds = await Promise.all(surfaces.map((layer) => layer.evaluate((el) => getComputedStyle(el).background)));
  const background = await page.evaluate((surfaceBackgrounds) => {
    const windowRoot = document.querySelector("#root")!.firstElementChild!;
    const background = getComputedStyle(windowRoot).background;
    const probe = document.createElement("div");
    probe.id = "contrast-window-probe";
    Object.assign(probe.style, { position: "fixed", inset: "0", zIndex: "2147483647", background });
    let parent = probe;
    for (const surfaceBackground of surfaceBackgrounds) {
      const overlay = document.createElement("div");
      Object.assign(overlay.style, { position: "absolute", inset: "0", background: surfaceBackground });
      parent.appendChild(overlay);
      parent = overlay;
    }
    document.body.appendChild(probe);
    return background;
  }, surfaceBackgrounds);
  try {
    const png = await page.screenshot({ animations: "disabled" });
    const values = await page.evaluate(async ({ png, foregrounds }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width; canvas.height = img.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(img, 0, 0);
      const pixels = context.getImageData(0, 0, img.width, img.height).data;
      const linear = Array.from({ length: 256 }, (_, n) => n / 255 <= 0.04045
        ? n / 255 / 12.92 : ((n / 255 + 0.055) / 1.055) ** 2.4);
      const luminance = (rgb: number[]) => linear[rgb[0]] * 0.2126 + linear[rgb[1]] * 0.7152 + linear[rgb[2]] * 0.0722;
      return foregrounds.map((foreground) => {
        const channels = foreground.color.match(/[\d.]+/g)!.map(Number);
        const light = luminance(channels);
        let ratio = Infinity;
        let worstPixel: number[] = [];
        for (let i = 0; i < pixels.length; i += 4) {
          const bg = luminance([pixels[i], pixels[i + 1], pixels[i + 2]]);
          const measured = (Math.max(light, bg) + 0.05) / (Math.min(light, bg) + 0.05);
          if (measured < ratio) { ratio = measured; worstPixel = [pixels[i], pixels[i + 1], pixels[i + 2]]; }
        }
        return { ...foreground, opaqueForeground: (channels[3] ?? 1) === 1, ratio, worstPixel };
      });
    }, { png: png.toString("base64"), foregrounds });
    return { name, background, surfaceBackgrounds, values };
  } finally {
    await page.locator("#contrast-window-probe").evaluate((el) => el.remove());
  }
}

for (const theme of ["fluent", "paper", "neon", "aurora", "pop"]) {
  for (const mode of ["light", "dark"] as const) {
    test(`${theme}/${mode}: rendered window gradients preserve text contrast`, async ({ context }, testInfo) => {
      test.setTimeout(90_000);
      let page = await context.newPage();
      await page.emulateMedia({ colorScheme: mode });
      await openApp(page, "settings", { theme, mode });
      const selected = page.locator('nav [aria-current="page"]');
      const measurements = [
        await paintedContrast(page, "settings window", [page.getByRole("heading", { name: "Display & text", exact: true }), page.getByText("vtest", { exact: true })]),
        await paintedContrast(page, "settings selection", [selected], selected),
      ];
      await page.locator("nav").getByRole("button", { name: "Clipboard history", exact: true }).click();
      await page.evaluate(() => {
        const mock = (window as any).__mock;
        mock.emit("capture://health", { ...mock.health, workerRunning: false });
      });
      const stopped = page.getByRole("status").filter({ hasText: "Capture processing has stopped." });
      await expect(stopped).toBeVisible();
      measurements.push(await paintedContrast(page, "settings worker warning", [stopped], stopped));
      await page.evaluate(() => {
        const target = window as any;
        const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
        target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd === "capture_set_paused"
          ? Promise.reject(new Error("injected_capture_error")) : invoke(cmd, args);
      });
      await page.getByRole("switch").first().click();
      const notice = page.getByRole("status").filter({ hasText: "injected_capture_error" });
      await expect(notice).toBeVisible();
      measurements.push(await paintedContrast(page, "settings notice", [notice], notice));
      await page.locator("nav").getByRole("button", { name: "Shortcuts", exact: true }).click();
      const conflict = page.getByRole("note").first();
      await expect(conflict).toBeVisible();
      measurements.push(await paintedContrast(page, "settings shortcut warning", [conflict], conflict));
      await page.close();
      page = await context.newPage();
      await page.emulateMedia({ colorScheme: mode });
      await openApp(page, "library", { theme, mode });
      const librarySelection = page.locator('aside [aria-current="page"]');
      await expect(librarySelection).toBeVisible();
      measurements.push(await paintedContrast(page, "library selection", [librarySelection], librarySelection));
      await page.evaluate(() => {
        const target = window as any;
        const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
        target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd === "open_panel"
          ? Promise.reject(new Error("injected_window_error")) : invoke(cmd, args);
      });
      await page.locator("aside").getByRole("button", { name: "Settings", exact: true }).click();
      const libraryError = page.getByRole("alert");
      await expect(libraryError).toBeVisible();
      measurements.push(await paintedContrast(page, "library error", [libraryError], libraryError));
      const dismiss = libraryError.getByRole("button", { name: "Dismiss", exact: true });
      await dismiss.hover();
      measurements.push(await paintedContrast(page, "library error action hover", [dismiss], [libraryError, dismiss]));
      await page.close();
      page = await context.newPage();
      await page.emulateMedia({ colorScheme: mode });
      await page.setViewportSize({ width: 520, height: 640 });
      await openApp(page, "welcome", { theme, mode });
      measurements.push(await paintedContrast(page, "welcome window", [page.locator("header p")]));
      await page.evaluate(() => {
        const target = window as any;
        const invoke = target.__TAURI_INTERNALS__.invoke.bind(target.__TAURI_INTERNALS__);
        target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd === "open_panel"
          ? Promise.reject(new Error("injected_window_error")) : invoke(cmd, args);
      });
      await page.getByRole("button", { name: "Change shortcuts" }).click();
      const alert = page.getByRole("alert");
      await expect(alert).toBeVisible();
      measurements.push(await paintedContrast(page, "welcome error", [alert], alert));
      await writeFile(testInfo.outputPath("window-contrast.json"), JSON.stringify(measurements, null, 2));
      await page.screenshot({ path: testInfo.outputPath("welcome-error.png") });
      await page.close();
      expect(measurements.flatMap((surface) => surface.values
        .filter((value) => !value.opaqueForeground || value.ratio < 4.5)
        .map((value) => ({ surface: surface.name, ...value })))).toEqual([]);
    });
  }
}
