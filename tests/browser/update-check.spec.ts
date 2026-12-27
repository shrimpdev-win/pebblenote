import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { openApp } from "./mock";

const SHOT_DIR = process.env.PEBBLENOTE_UI_SHOT_DIR;
const UPDATE_API = "https://shrimpdev.win/api/version/pebblenote";
const PKG = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
const CURRENT_VERSION = PKG.version;

function nextStableVersion(version: string): string {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) throw new Error(`Invalid package.json version: ${version}`);
  return `${Number(match[1]) + 1}.${Number(match[2]) + 10}.${Number(match[3])}`;
}

const NEWER_VERSION = nextStableVersion(CURRENT_VERSION);

async function saveShot(page: import("@playwright/test").Page, name: string) {
  if (!SHOT_DIR) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: true });
}

async function useLanguage(page: import("@playwright/test").Page, language: string) {
  await page.evaluate((lang) => {
    const mock = (window as any).__mock;
    Object.assign(mock.settings, { language: lang, resolvedLanguage: lang });
    mock.emit("settings://changed", { ...mock.settings });
  }, language);
  await expect(page.locator("html")).toHaveAttribute("lang", language);
}

test("flow 1: manual update check stays offline until clicked, verifies up-to-date/available/failed, and opens fixed page only on separate click", async ({ page }) => {
  const pageErrors: string[] = [];
  const unexpectedConsoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("ERR_INTERNET_DISCONNECTED")) {
      unexpectedConsoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  let requests = 0;
  let mode: "current" | "available" | "failed" | "hold" = "current";
  let releaseHold: (() => void) | null = null;
  await page.route(UPDATE_API, async (route) => {
    requests++;
    if (mode === "hold") {
      await new Promise<void>((resolve) => { releaseHold = resolve; });
      await route.fulfill({
        status: 200,
        headers: { "access-control-allow-origin": "*" },
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({ slug: "pebblenote", version: CURRENT_VERSION }),
      });
      return;
    }
    if (mode === "failed") {
      await route.abort("internetdisconnected");
      return;
    }
    const version = mode === "available" ? NEWER_VERSION : CURRENT_VERSION;
    await route.fulfill({
      status: 200,
      headers: { "access-control-allow-origin": "*" },
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({ slug: "pebblenote", version, url: "https://evil.example/ignored" }),
    });
  });

  await openApp(page, "settings");
  await useLanguage(page, "ko");
  await page.getByRole("navigation").getByRole("button", { name: "사용법·정보", exact: true }).click();
  await expect(page.getByText(`현재 버전: v${CURRENT_VERSION}`, { exact: true })).toBeVisible();
  await expect(page.getByText("기본적으로 오프라인으로 동작합니다.", { exact: false })).toBeVisible();
  expect(requests).toBe(0);

  // Deduplicated check while in flight -> up to date
  mode = "hold";
  const checkBtn = page.getByRole("button", { name: "업데이트 확인", exact: true });
  await checkBtn.click();
  await expect(page.getByRole("button", { name: "업데이트를 확인하는 중…", exact: true })).toBeDisabled();
  expect(requests).toBe(1);
  releaseHold?.();
  await expect(page.getByText(`최신 버전을 사용 중입니다 (v${CURRENT_VERSION}).`, { exact: true })).toBeVisible();

  // New version available -> separate button required to open fixed official page
  mode = "available";
  await checkBtn.click();
  await expect(page.getByText(`새 버전 v${NEWER_VERSION}을 사용할 수 있습니다.`, { exact: true })).toBeVisible();
  const openBtn = page.getByRole("button", { name: "공식 다운로드 페이지 열기", exact: true });
  await expect(openBtn).toBeVisible();
  expect(await page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "open_update_page").length)).toBe(0);
  await saveShot(page, "01-settings-update-available-ko.png");
  await openBtn.click();
  await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((c: any) => c.cmd === "open_update_page").length)).toBe(1);

  // Offline failure -> clear alert and retryable
  mode = "failed";
  await checkBtn.click();
  await expect(page.getByRole("alert")).toContainText("업데이트를 확인하지 못했습니다.");
  await expect(openBtn).toHaveCount(0);
  await saveShot(page, "02-settings-update-failed-ko.png");

  // Dark + narrow viewport layout check
  await page.setViewportSize({ width: 448, height: 392 });
  await page.evaluate(() => {
    const mock = (window as any).__mock;
    Object.assign(mock.settings, { mode: "dark" });
    mock.emit("settings://changed", { ...mock.settings });
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await checkBtn.scrollIntoViewIfNeeded();
  const overflow = await page.locator("main").evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await saveShot(page, "03-settings-update-narrow-dark.png");
  expect(pageErrors).toEqual([]);
  expect(unexpectedConsoleErrors).toEqual([]);
});

test("opt-in updates share the 12h cache, never auto-open and respect dismissal scope", async ({ page, context }) => {
  let requests = 0;
  await context.route(UPDATE_API, route => {
    requests++;
    return route.fulfill({
      headers: { "access-control-allow-origin": "*" },
      json: { slug: "pebblenote", version: NEWER_VERSION, date: "2026-12-26" },
    });
  });
  const settings = await context.newPage();
  await openApp(settings, "settings");
  await useLanguage(settings, "ko");
  await settings.getByRole("navigation").getByRole("button", { name: "사용법·정보" }).click();
  const toggle = settings.getByRole("switch", { name: /업데이트 자동 확인/ });
  await expect(toggle).not.toBeChecked();

  await page.setViewportSize({ width: 360, height: 480 });
  await page.clock.install();
  await openApp(page, "flyout");
  await useLanguage(page, "ko");
  await page.clock.fastForward(3000);
  expect(requests).toBe(0);
  await toggle.click();
  await expect(toggle).toBeChecked();
  const icon = page.getByRole("button", { name: `새 버전 v${NEWER_VERSION} 안내` });
  const dialog = page.getByRole("dialog");
  await expect(icon).toBeVisible();
  expect(requests).toBe(1);
  await expect(dialog).toHaveCount(0);
  await saveShot(page, "08-update-icon.png");
  await icon.click();
  await expect(dialog).toContainText("2026-12-26");
  await expect(dialog).toHaveCSS("width", "284px");
  await saveShot(page, "09-update-open.png");
  await page.keyboard.press("Escape");
  await expect(icon).toBeFocused();
  await expect(dialog).toHaveCount(0);
  await icon.click();
  await dialog.getByText("개발새우에서 받기").click();
  await expect.poll(() => page.evaluate(() => {
    const { __mock } = window as Window & { __mock: { calls: { cmd: string }[] } };
    return __mock.calls.filter(call => call.cmd === "open_update_page").length;
  })).toBe(1);
  await icon.click();
  await dialog.getByText("나중에").click();
  await expect(icon).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("combobox")).toBeVisible();
  await useLanguage(page, "ko");
  await expect(icon).toBeVisible();
  await page.clock.fastForward(3000);
  expect(requests).toBe(1);
  await icon.click();
  await dialog.getByText("이번 버전 건너뛰기").click();
  await page.clock.fastForward(12 * 60 * 60 * 1000);
  await page.reload();
  await expect(page.getByRole("combobox")).toBeVisible();
  await useLanguage(page, "ko");
  await expect.poll(() => requests).toBe(2);
  await expect(icon).toHaveCount(0);
  await settings.getByRole("button", { name: /건너뛰기 취소/ }).click();
  await expect(icon).toBeVisible();
  await page.setViewportSize({ width: 300, height: 420 });
  await icon.click();
  await expect(dialog).toBeVisible();
  await saveShot(page, "10-update-small.png");
  await dialog.getByText("자동 확인 끄기").click();
  await expect(toggle).not.toBeChecked();
  await expect(icon).toHaveCount(0);
});

test("flow 2: note save failure, long title, narrow dark viewport, and recovery", async ({ page }) => {
  const pageErrors: string[] = [];
  const unexpectedConsoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("ERR_INTERNET_DISCONNECTED")) {
      unexpectedConsoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const longTitle = "합성긴제목테스트_가나다라마바사아자차카타파하_LongSyntheticNoteTitleForNarrowDarkOverflowCheck_0123456789";
  await page.setViewportSize({ width: 320, height: 280 });
  await openApp(page, "note-1", {
    mode: "dark",
    save: "fail",
    note: { title: longTitle, contentText: "기존 저장된 합성 메모" },
    settings: { language: "ko", resolvedLanguage: "ko", mode: "dark", noteTitleAlwaysVisible: true },
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.locator(".tiptap").click();
  await page.keyboard.type(" 추가된 미저장 텍스트");
  await expect(page.getByRole("alert")).toContainText("저장");
  const overflow = await page.locator("[data-note-surface]").evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await saveShot(page, "04-note-save-error-long-title-narrow-dark.png");

  // Recover by allowing save and clicking retry
  await page.evaluate(() => { (window as any).__mock.save = "ok"; });
  await page.getByRole("button", { name: "저장 다시 시도", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const lastSave = await page.evaluate(() => {
    const saves = (window as any).__mock.calls.filter((c: any) => c.cmd === "note_save");
    return saves[saves.length - 1]?.args;
  });
  expect(typeof lastSave?.draftAt).toBe("number");
  expect(lastSave.contentText).toContain("추가된 미저장 텍스트");
  expect(pageErrors).toEqual([]);
  expect(unexpectedConsoleErrors).toEqual([]);
});

test("flow 3: library and flyout handle empty state, long note names, narrow viewport, and dark mode", async ({ page }) => {
  const pageErrors: string[] = [];
  const unexpectedConsoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("ERR_INTERNET_DISCONNECTED")) {
      unexpectedConsoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  // Empty clipboard flyout in dark narrow viewport
  await page.setViewportSize({ width: 360, height: 480 });
  await openApp(page, "flyout", {
    mode: "dark",
    clips: [],
    settings: { language: "ko", resolvedLanguage: "ko", mode: "dark" },
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const flyoutOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(flyoutOverflow).toBeLessThanOrEqual(1);
  await saveShot(page, "05-flyout-empty-narrow-dark.png");

  // Library with long synthetic title + empty filtered state in narrow dark viewport
  const longName = "초장문합성메모제목_프로젝트복구검증및동기화성능테스트시나리오_VeryLongUnbrokenSyntheticTitle_9876543210";
  await page.setViewportSize({ width: 480, height: 420 });
  await openApp(page, "library", {
    mode: "dark",
    notes: [{ id: 1, title: longName, contentText: "합성 메모 본문 미리보기", visible: true }],
    settings: { language: "ko", resolvedLanguage: "ko", mode: "dark" },
  });
  await expect(page.getByText(longName.slice(0, 20), { exact: false })).toBeVisible();
  const libOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(libOverflow).toBeLessThanOrEqual(1);
  await saveShot(page, "06-library-long-title-narrow-dark.png");

  // Empty search state in library
  await page.getByRole("textbox", { name: "메모 검색…", exact: true }).fill("일치하는메모없음_zzqx");
  await expect(page.getByText("검색 결과가 없습니다.", { exact: true })).toBeVisible();
  await saveShot(page, "07-library-empty-search-dark.png");
  expect(pageErrors).toEqual([]);
  expect(unexpectedConsoleErrors).toEqual([]);
});
