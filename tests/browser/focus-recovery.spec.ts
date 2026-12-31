import { expect, test, type Page } from "@playwright/test";
import { applyPanel, openAdvancedSettings, openApp } from "./mock";

const applyTrigger = (page: Page) => page.getByRole("button", { name: "Apply to existing notes…", exact: true });
async function openBackground(page: Page) {
  await openApp(page, "settings");
  await page.getByRole("navigation").getByRole("button", { name: "Notes", exact: true }).click();
}
async function openChoice(page: Page) {
  await applyTrigger(page).focus();
  await page.keyboard.press("Enter");
  await expect(applyPanel(page)).toBeVisible();
}

test("settings keyboard opens the apply choices at the first checkbox", async ({ page }, testInfo) => {
  await openBackground(page);
  await openChoice(page);
  await expect(applyPanel(page).getByRole("checkbox", { name: "Color", exact: true })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath("settings-choice-focus.png") });
});

test("settings cancel returns focus to the apply trigger", async ({ page }) => {
  await openBackground(page);
  await openChoice(page);
  await applyPanel(page).getByRole("button", { name: "Cancel", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(applyTrigger(page)).toBeFocused();
});

test("settings count failure returns focus after the choices disappear", async ({ page }) => {
  await openBackground(page);
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd === "notes_count_active"
      ? new Promise((_resolve, reject) => { target.__failCount = () => reject(new Error("injected_count_error")); })
      : invoke(cmd, args);
  });
  await openChoice(page);
  await applyPanel(page).getByRole("checkbox", { name: "Color", exact: true }).focus();
  await page.evaluate(() => (window as any).__failCount());
  await expect(applyPanel(page)).toHaveCount(0);
  await expect(page.getByText("injected_count_error", { exact: false })).toBeVisible();
  await expect(applyTrigger(page)).toBeFocused();
});

for (const leavePanel of ["stay", "navigation", "pointer"] as const) {
  test(`settings apply completion ${leavePanel === "stay" ? "returns focus to its trigger" : `preserves the user's ${leavePanel} destination`}`, async ({ page }) => {
    await openBackground(page);
    await page.evaluate(() => { (window as any).__mock.apply = "hold"; });
    await openChoice(page);
    await applyPanel(page).getByRole("checkbox", { name: "Color", exact: true }).check();
    const apply = applyPanel(page).getByRole("button", { name: "Apply", exact: true });
    await expect(apply).toBeEnabled();
    await apply.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingApplies.length)).toBe(1);
    const navigation = page.getByRole("navigation").getByRole("button", { name: "Display & text", exact: true });
    if (leavePanel === "navigation") await navigation.focus();
    if (leavePanel === "pointer") await page.locator("main").click({ position: { x: 2, y: 2 } });
    await page.evaluate(() => (window as any).__mock.pendingApplies.splice(0).forEach((resolve: () => void) => resolve()));
    await expect(applyPanel(page)).toHaveCount(0);
    await expect(leavePanel === "navigation" ? navigation : leavePanel === "pointer" ? page.locator("body") : applyTrigger(page)).toBeFocused();
  });
}

test("settings failed apply keeps choices and restores keyboard retry access", async ({ page }) => {
  await openBackground(page);
  await page.evaluate(() => { (window as any).__mock.apply = "fail"; });
  await openChoice(page);
  const color = applyPanel(page).getByRole("checkbox", { name: "Color", exact: true });
  await color.check();
  await applyPanel(page).getByRole("button", { name: "Apply", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(applyPanel(page)).toBeVisible();
  await expect(color).toBeChecked();
  await expect(color).toBeFocused();
});

for (const staleResult of ["success", "failure"] as const) {
  test(`settings ignores an obsolete count ${staleResult} after reopening choices`, async ({ page }) => {
    await openBackground(page);
    await page.evaluate(() => {
      const target = window as any;
      const invoke = target.__TAURI_INTERNALS__.invoke;
      target.__counts = [];
      target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd === "notes_count_active"
        ? new Promise((resolve, reject) => target.__counts.push({ resolve, reject })) : invoke(cmd, args);
    });
    await openChoice(page);
    await applyPanel(page).getByRole("button", { name: "Cancel", exact: true }).click();
    await openChoice(page);
    await page.evaluate(() => (window as any).__counts[1].resolve(7));
    await expect(applyPanel(page)).toContainText("7 notes will change.");
    await applyPanel(page).getByRole("checkbox", { name: "Color", exact: true }).focus();
    await page.evaluate((result) => {
      const old = (window as any).__counts[0];
      if (result === "success") old.resolve(99); else old.reject(new Error("obsolete_count_error"));
    }, staleResult);
    await expect(applyPanel(page)).toContainText("7 notes will change.");
    await expect(applyPanel(page).getByRole("checkbox", { name: "Color", exact: true })).toBeFocused();
    await expect(page.getByText("obsolete_count_error", { exact: false })).toHaveCount(0);
  });
}

const settingsSection = (page: Page, name: string) => page.getByRole("navigation").getByRole("button", { name, exact: true });

// Saving disables the form, which drops keyboard focus to <body>; it has to come back.
for (const control of ["select", "switch", "segmented choice"] as const) {
  test(`settings ${control} keeps keyboard focus after its change is saved`, async ({ page }) => {
    const hash = "a".repeat(64);
    await openApp(page, "settings", { settings: { defaultNoteBg: { hash, tint: 64, blur: false, pos: 50 }, defaultNoteBgChoices: [hash], noteBackgrounds: [hash] } });
    if (control !== "select") await settingsSection(page, "Notes").click();
    if (control === "segmented choice") await openAdvancedSettings(page);
    const target = control === "select" ? page.getByRole("combobox", { name: "Default font size", exact: true })
      : control === "switch" ? page.getByRole("switch", { name: /^Snap notes together/ })
      : page.getByRole("group", { name: "Position", exact: true }).getByRole("button", { name: "Bottom", exact: true });
    await target.focus();
    await page.keyboard.press(control === "select" ? "ArrowDown" : "Space");
    await expect.poll(() => page.evaluate(() => (window as any).__mock.calls.filter((call: any) => call.cmd === "settings_update").length)).toBe(1);
    await expect(page.locator('aside [aria-live="polite"]')).toHaveText("Saved");
    await expect(target).toBeFocused();
  });
}

for (const elsewhere of [false, true]) {
  test(`settings delayed save ${elsewhere ? "leaves focus where the user moved it" : "returns focus to the control"}`, async ({ page }) => {
    await openApp(page, "settings");
    const size = page.getByRole("combobox", { name: "Default font size", exact: true });
    await page.evaluate(() => { (window as any).__mock.holdSettings = true; });
    await size.focus();
    await page.keyboard.press("ArrowDown");
    await expect(size).toBeDisabled();
    await expect(page.locator("body")).toBeFocused();
    const navigation = settingsSection(page, "Display & text");
    if (elsewhere) await navigation.focus();
    await page.evaluate(() => { const mock = (window as any).__mock; mock.holdSettings = false; mock.pendingSettings.splice(0).forEach((done: () => void) => done()); });
    await expect(size).toBeEnabled();
    await expect(elsewhere ? navigation : size).toBeFocused();
  });
}

test("settings startup switch keeps keyboard focus across the Windows round trip", async ({ page }) => {
  await openApp(page, "settings");
  const startup = page.getByRole("switch", { name: /^Start with Windows/ });
  await expect(startup).toBeEnabled();
  await page.evaluate(() => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => cmd === "autostart_set"
      ? new Promise((resolve) => { target.__finishStartup = resolve; })
      : invoke(cmd, args);
  });
  await startup.focus();
  await page.keyboard.press("Space");
  await expect(startup).toBeDisabled();
  await expect(page.locator("body")).toBeFocused();
  await page.evaluate(() => (window as any).__finishStartup({ autostart: true, autostartError: null, autostartBusy: false, autostartRevision: 5 }));
  await expect(startup).toBeChecked();
  await expect(startup).toBeFocused();
});

async function libraryFixture(page: Page, count: number, trash = false, fontSize?: number) {
  await openApp(page, "library", { fontSize, note: { deletedAt: trash ? 1 : null } });
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.evaluate(({ count, trash }) => {
    const target = window as any;
    const invoke = target.__TAURI_INTERNALS__.invoke;
    let rows = Array.from({ length: count }, (_, i) => ({ ...target.__mock.note, id: i + 1, title: `Note ${i + 1}`, deletedAt: trash ? 1 : null }));
    target.__TAURI_INTERNALS__.invoke = (cmd: string, args: any) => {
      if (cmd === "notes_page") return Promise.resolve({ items: rows, nextOffset: null });
      if (["note_delete", "note_purge", "note_restore", "note_hide"].includes(cmd)) {
        return new Promise<void>((resolve) => {
          target.__removeFromList = () => {
            rows = rows.filter((row) => row.id !== args.id);
            target.__mock.emit("note://changed", { id: args.id });
          };
          target.__resolveRemoval = resolve;
          target.__finishRemoval = () => { target.__removeFromList(); resolve(); };
        });
      }
      return invoke(cmd, args);
    };
    target.__mock.emit("note://changed", { id: 0 });
  }, { count, trash });
  if (trash) await page.locator("aside button").nth(4).click();
  await expect(page.getByRole("article", { name: "Note 1", exact: true })).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(count);
}

for (const removed of [1, 3]) {
  test(`library trashing card ${removed} focuses the nearest remaining card after refresh`, async ({ page }, testInfo) => {
    await libraryFixture(page, 3);
    const card = page.getByRole("article", { name: `Note ${removed}`, exact: true });
    await card.focus();
    await card.getByRole("button", { name: "Move to trash", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.evaluate(() => (window as any).__finishRemoval());
    await expect(card).toHaveCount(0);
    await expect(page.getByRole("article", { name: "Note 2", exact: true })).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath("library-removal-focus.png") });
  });
}

for (const [removed, neighbour] of [[1, 2], [3, 2]]) {
  test(`library permanent deletion of card ${removed} moves focus to card ${neighbour}`, async ({ page }) => {
    await libraryFixture(page, 3, true);
    const card = page.getByRole("article", { name: `Note ${removed}`, exact: true });
    await card.focus();
    await card.getByRole("button", { name: "Delete permanently", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete 1 note permanently", exact: true }).click();
    await page.evaluate(() => {
      // Installed by libraryFixture, which holds the removal until the test releases it.
      const fixture = window as unknown as { __finishRemoval: () => void };
      fixture.__finishRemoval();
    });
    await expect(card).toHaveCount(0);
    await expect(page.getByRole("article", { name: `Note ${neighbour}`, exact: true })).toBeFocused();
  });
}

test("library permanent deletion of the last card returns focus to search", async ({ page }) => {
  await libraryFixture(page, 1, true);
  const card = page.getByRole("article", { name: "Note 1", exact: true });
  await card.focus();
  await card.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete 1 note permanently", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.evaluate(() => (window as any).__finishRemoval());
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Search notes…", exact: true })).toBeFocused();
});

const noteCard = (page: Page, id: number) => page.getByRole("article", { name: `Note ${id}`, exact: true });

test("library arrow keys move between cards as laid out and Tab stops on one card", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 640 });
  await libraryFixture(page, 7);
  // Three columns at this width, so the last row holds Note 7 alone.
  await noteCard(page, 1).focus();
  for (const [key, id] of [["ArrowRight", 2], ["ArrowDown", 5], ["ArrowDown", 7], ["Home", 1], ["End", 7], ["ArrowUp", 4], ["ArrowLeft", 3]] as const) {
    await page.keyboard.press(key);
    await expect(noteCard(page, id), key).toBeFocused();
  }
  // Two rows are in view: a page is two rows down the same column, stopping at the last one.
  await page.keyboard.press("Home");
  for (const [key, id] of [["PageDown", 7], ["PageUp", 1], ["ArrowRight", 2], ["PageDown", 5], ["PageUp", 2], ["ArrowRight", 3]] as const) {
    await page.keyboard.press(key);
    await expect(noteCard(page, id), key).toBeFocused();
  }
  const select = page.getByRole("button", { name: "Select multiple", exact: true });
  await page.keyboard.press("Shift+Tab");
  await expect(select).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(noteCard(page, 3)).toBeFocused();
  for (const name of ["Hide", "Rename", "Move to trash"]) {
    await page.keyboard.press("Tab");
    await expect(noteCard(page, 3).getByRole("button", { name, exact: true })).toBeFocused();
  }
  // No other card or card button is a Tab stop.
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest("[data-note-id]")))).toBe(false);
});

test("library F2 selects the title and Enter or Escape return to the card; Delete says what it did", async ({ page }) => {
  await libraryFixture(page, 3);
  const card = noteCard(page, 1);
  await card.focus();
  await page.keyboard.press("F2");
  const title = card.getByRole("textbox", { name: "Rename", exact: true });
  await expect(title).toBeFocused();
  expect(await title.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd, input.value.length])).toEqual([0, 6, 6]);
  // Editing keys stay in the field: nothing moves or goes to the trash.
  await page.keyboard.press("End");
  await page.keyboard.press("Home");
  await page.keyboard.press("Delete");
  await expect(title).toHaveValue("ote 1");
  await page.keyboard.press("Escape");
  await expect(card).toBeFocused();
  await page.keyboard.press("F2");
  await page.keyboard.type("Renamed");
  await page.keyboard.press("Enter");
  await expect(card).toBeFocused();
  await page.keyboard.press("Delete");
  await page.evaluate(() => {
    const fixture = window as unknown as { __finishRemoval: () => void };
    fixture.__finishRemoval();
  });
  await expect(card).toHaveCount(0);
  await expect(noteCard(page, 2)).toBeFocused();
  await expect(page.getByText("Moved 1 note to the trash.", { exact: false })).toBeVisible();
});

test("library Delete in the trash asks first and returns to the card on cancel", async ({ page }) => {
  await libraryFixture(page, 2, true);
  await noteCard(page, 1).focus();
  await page.keyboard.press("Delete");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Permanently delete 1 note?");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(noteCard(page, 1)).toBeFocused();
});

test("library hiding from a card button keeps the focus on the card", async ({ page }) => {
  await libraryFixture(page, 2);
  const card = noteCard(page, 1);
  await card.focus();
  await card.getByRole("button", { name: "Hide", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.evaluate(() => {
    const fixture = window as unknown as { __resolveRemoval: () => void };
    fixture.__resolveRemoval();
  });
  await expect(card.getByRole("button", { name: "Hide", exact: true })).toBeEnabled();
  await expect(card).toBeFocused();
});

test("library selection mode starts on the first card; Delete takes only what is selected", async ({ page }) => {
  await libraryFixture(page, 3);
  await page.getByRole("button", { name: "Select multiple", exact: true }).click();
  await expect(noteCard(page, 1)).toBeFocused();
  // Nothing selected yet: Delete on the card does nothing.
  await page.keyboard.press("Delete");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Space");
  await expect(page.getByRole("checkbox", { name: "Select note: Note 2", exact: true })).toBeChecked();
  // "Clear" disables itself: the card the keys were on takes the focus back.
  await page.getByRole("button", { name: "Clear selection", exact: true }).click();
  await expect(noteCard(page, 2)).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Delete");
  const batches = await page.evaluate(() => {
    const { __mock: mock } = window as unknown as { __mock: { calls: { cmd: string; args: { ids?: number[] } }[] } };
    return mock.calls.filter((call) => call.cmd === "notes_bulk" || call.cmd === "note_delete").map((call) => call.args.ids);
  });
  expect(batches).toEqual([[2]]);
  await page.getByRole("button", { name: "Done selecting", exact: true }).click();
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.hasAttribute("data-note-id"))).toBe(true);
});

test("library narrow layout has one scroll and keeps the keyboard card above the notice", async ({ page }) => {
  await page.setViewportSize({ width: 630, height: 448 });
  await libraryFixture(page, 9, false, 20);
  const card = noteCard(page, 1);
  await card.focus();
  // The list grows with its cards; only the window scrolls.
  expect(await card.evaluate((element) => {
    const list = element.parentElement!;
    return list.scrollHeight - list.clientHeight;
  })).toBeLessThanOrEqual(1);
  await page.keyboard.press("Delete");
  await page.evaluate(() => {
    const fixture = window as unknown as { __finishRemoval: () => void };
    fixture.__finishRemoval();
  });
  const notice = page.getByText("Moved 1 note to the trash.", { exact: false });
  await expect(notice).toBeVisible();
  for (const [key, id] of [["End", 9], ["Home", 2], ["PageDown", 4], ["ArrowDown", 6]] as const) {
    await page.keyboard.press(key);
    await expect(noteCard(page, id), key).toBeFocused();
    const box = (await noteCard(page, id).boundingBox())!;
    expect(box.y, key).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, key).toBeLessThanOrEqual((await notice.boundingBox())!.y + 0.5);
  }
  // Picking notes further down keeps what can be done with them in view.
  await noteCard(page, 6).click({ modifiers: ["Control"] });
  await page.keyboard.press("End");
  await expect(page.getByRole("button", { name: "Done selecting", exact: true })).toBeInViewport({ ratio: 1 });
});

for (const destination of ["search", "card", "pointer", "scope"] as const) {
  test(`library async removal preserves focus moved to another ${destination}`, async ({ page }) => {
    await libraryFixture(page, 3);
    const card = page.getByRole("article", { name: "Note 1", exact: true });
    await card.focus();
    await card.getByRole("button", { name: "Move to trash", exact: true }).focus();
    await page.keyboard.press("Enter");
    const next = destination === "search" ? page.getByRole("textbox", { name: "Search notes…", exact: true })
      : destination === "card" ? page.getByRole("article", { name: "Note 3", exact: true })
      : destination === "scope" ? page.getByRole("complementary").getByRole("button", { name: "Hidden", exact: true }) : page.locator("body");
    if (destination === "pointer") await page.locator("main").click({ position: { x: 2, y: 2 } });
    else if (destination === "scope") await next.click();
    else await next.focus();
    await page.evaluate(() => (window as any).__finishRemoval());
    await expect(card).toHaveCount(0);
    await expect(next).toBeFocused();
  });
}

for (const action of ["restore", "hide", "early-list"] as const) {
  test(`library ${action} removal recovers focus at the actual list commit`, async ({ page }) => {
    await libraryFixture(page, 2, action === "restore");
    if (action === "hide") await page.getByRole("complementary").getByRole("button", { name: "Open notes", exact: true }).click();
    const card = page.getByRole("article", { name: "Note 1", exact: true });
    await card.focus();
    await card.getByRole("button", { name: action === "restore" ? "Restore" : action === "hide" ? "Hide" : "Move to trash", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.evaluate((early) => {
      const target = window as any;
      if (early) target.__removeFromList(); else target.__finishRemoval();
    }, action === "early-list");
    await expect(card).toHaveCount(0);
    const next = page.getByRole("article", { name: "Note 2", exact: true });
    await expect(next).toBeFocused();
    if (action === "early-list") {
      await page.evaluate(() => (window as any).__resolveRemoval());
      await expect(next).toBeFocused();
    }
  });
}
