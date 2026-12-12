import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { openAdvancedSettings, openApp } from "./mock";

const themes = ["fluent", "paper", "neon", "aurora", "pop"];
const scenarios = [
  { name: "default", width: 640, height: 560, fontSize: 13, language: "en" },
  { name: "narrow Korean", width: 448, height: 392, fontSize: 13, language: "ko" },
  { name: "large text", width: 448, height: 392, fontSize: 20, language: "en" },
  { name: "large Korean text", width: 448, height: 392, fontSize: 20, language: "ko" },
];

async function cardSpacing(page: Page) {
  return page.locator("main").evaluate((main) => {
    const zoom = parseFloat(document.documentElement.style.zoom) || 1;
    const cards = [...main.querySelectorAll<HTMLElement>('[class*="_block_"]')].map((card) => {
      const label = card.querySelector<HTMLElement>(':scope > [class*="_rowLabel_"]')!;
      const next = label.nextElementSibling!;
      const text = document.createRange();
      text.selectNodeContents(label);
      const textBounds = text.getBoundingClientRect();
      const labelBounds = label.getBoundingClientRect();
      const nextBounds = next.getBoundingClientRect();
      return {
        title: label.childNodes[0]?.textContent?.trim(),
        labelHeight: labelBounds.height / zoom,
        textHeight: textBounds.height / zoom,
        blankAfterText: (labelBounds.bottom - textBounds.bottom) / zoom,
        gapToContent: (nextBounds.top - textBounds.bottom) / zoom,
        cardWidth: card.clientWidth,
        cardScrollWidth: card.scrollWidth,
      };
    });
    return { cards, clientWidth: main.clientWidth, scrollWidth: main.scrollWidth };
  });
}

for (const theme of themes) {
  for (const scenario of scenarios) {
    test(`${theme} ${scenario.name}: setting cards place controls directly after their descriptions`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: scenario.width, height: scenario.height });
      await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#648dbf"/></svg>',
      }));
      await openApp(page, "settings", {
        theme, fontSize: scenario.fontSize,
        settings: {
          noteBackgrounds: ["a".repeat(64), "b".repeat(64)],
          excludedApps: ["PasswordManager.exe", "AnApplicationWithAnEspeciallyLongExecutableName.exe"],
        },
      });
      if (scenario.language === "ko") {
        // Language resolution belongs to Rust; the transport fixture does not
        // calculate resolvedLanguage when a language setting changes.
        await page.evaluate(() => {
          const mock = (window as any).__mock;
          Object.assign(mock.settings, { language: "ko", resolvedLanguage: "ko" });
          mock.emit("settings://changed", { ...mock.settings });
        });
        await expect(page.locator("html")).toHaveAttribute("lang", "ko");
      }
      const sections = page.locator("nav button");
      const observations = [];
      for (let index = 0; index < await sections.count(); index++) {
        await sections.nth(index).click();
        // Folded rows are measured too: a closed fold has no layout to check.
        if (await page.locator('main details[class*="_advanced_"]').count()) await openAdvancedSettings(page);
        const section = await sections.nth(index).textContent();
        const layout = await cardSpacing(page);
        observations.push({ section, ...layout });
        expect.soft(layout.scrollWidth, `${section} horizontal overflow`).toBeLessThanOrEqual(layout.clientWidth + 1);
        for (const card of layout.cards) {
          // Measure actual text-to-content spacing, not the declared flex basis.
          // A column card must not reserve a row's 200px width as label height.
          expect.soft(card.blankAfterText, `${section}: ${card.title} empty label space`).toBeLessThanOrEqual(4);
          expect.soft(card.gapToContent, `${section}: ${card.title} description/control gap`).toBeGreaterThanOrEqual(4);
          expect.soft(card.gapToContent, `${section}: ${card.title} description/control gap`).toBeLessThanOrEqual(16);
          expect.soft(card.cardScrollWidth, `${section}: ${card.title} horizontal overflow`).toBeLessThanOrEqual(card.cardWidth + 1);
        }
        if (theme === "paper" && scenario.name === "default" && index < 2) {
          await page.locator("main").evaluate((main) => { main.scrollTop = 0; });
          await page.screenshot({ path: testInfo.outputPath(`paper-${index === 0 ? "general" : "background"}.png`) });
        }
      }
      expect(observations.flatMap((section) => section.cards).length).toBeGreaterThanOrEqual(10);
      await writeFile(testInfo.outputPath("card-spacing.json"), JSON.stringify({ theme, scenario, observations }, null, 2));
    });
  }
}
