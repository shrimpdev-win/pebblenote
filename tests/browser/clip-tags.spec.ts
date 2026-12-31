import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

test("tag panel (Variant 2 / 1B) searches, toggles Untagged only, filters checkboxes, and creates/edits/deletes tags", async ({ page }) => {
  await page.setViewportSize({ width: 300, height: 480 });
  await openApp(page, "tagpanel", {
    tags: [
      { id: 1, name: "Work", color: "#2563eb", clipCount: 2 },
      { id: 2, name: "Links", color: "#059669", clipCount: 1 },
    ],
  });
  const deleteCalls = () => page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "tag_delete").map((c: any) => c.args.id),
  );

  // Search filters list and offers inline create when no match exists.
  const search = page.getByLabel("Search tags…");
  await search.fill("Urgent");
  await page.getByRole("button", { name: "Add 'Urgent'", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: /Urgent/ })).toBeVisible();

  // Multi-checkbox selection emits filter; "Untagged only" clears tag checkboxes.
  await page.getByRole("checkbox", { name: /Work/ }).click();
  await page.getByRole("checkbox", { name: /Links/ }).click();
  expect(await page.evaluate(() => (window as any).__mock.tagFilter)).toEqual({ tagIds: [1, 2], untaggedOnly: false });

  const untagged = page.getByRole("checkbox", { name: "Untagged only", exact: true });
  await untagged.click();
  await expect(untagged).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => (window as any).__mock.tagFilter)).toEqual({ tagIds: [], untaggedOnly: true });

  // Show all resets filter cleanly.
  await page.getByRole("button", { name: "Show all", exact: true }).click();
  await expect(untagged).toHaveAttribute("aria-checked", "false");
  expect(await page.evaluate(() => (window as any).__mock.tagFilter)).toEqual({ tagIds: [], untaggedOnly: false });

  // Inline edit renames a tag and returns focus to its edit button.
  await page.getByRole("button", { name: "Links Edit", exact: true }).click();
  const renameInput = page.getByLabel("Rename tag");
  // The old name is selected, so typing replaces it.
  await page.keyboard.type("References");
  await expect(renameInput).toHaveValue("References");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: /References/ })).toBeVisible();
  const editReferences = page.getByRole("button", { name: "References Edit", exact: true });
  await expect(editReferences).toBeFocused();

  // Delete asks first: Cancel and Escape keep the tag, and Escape closes one layer at a time.
  await editReferences.click();
  const deleteBtn = page.getByRole("button", { name: "Delete", exact: true });
  const dialog = page.getByRole("alertdialog", { name: "Delete the tag 'References'?", exact: true });
  await deleteBtn.click();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(deleteBtn).toBeFocused();
  await deleteBtn.click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(renameInput).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(renameInput).toHaveCount(0);
  await expect(editReferences).toBeFocused();
  await expect(page.getByRole("checkbox", { name: /References/ })).toBeVisible();
  expect(await deleteCalls()).toEqual([]);

  // Confirming deletes once; focus moves to the row that took the deleted tag's place.
  await editReferences.click();
  await deleteBtn.click();
  await dialog.getByRole("button", { name: "Delete tag", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: /References/ })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: /Urgent/ })).toBeFocused();
  expect(await deleteCalls()).toEqual([2]);
});

test("flyout assigns and creates tags from right-click menu and filters via tagpanel events", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 620 });
  await openApp(page, "flyout", {
    tags: [{ id: 1, name: "Work", color: "#2563eb" }],
    clips: [
      { id: 10, preview: "Weekly meeting agenda", tagIds: [1] },
      { id: 20, preview: "Untagged address note", tagIds: [] },
    ],
  });

  // Right-click menu -> Tags… -> create & assign new tag immediately.
  await page.locator("#clip-20").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Tags…", exact: true }).click();
  const popover = page.getByRole("dialog", { name: "Assign tags", exact: true });
  await expect(popover).toBeVisible();
  const quickAdd = popover.getByLabel("Add & assign new tag…");
  await quickAdd.fill("Address");
  await quickAdd.press("Enter");
  await expect(page.locator("#clip-20").getByRole("button", { name: "Address", exact: true })).toBeVisible();

  // Close popover with Escape and filter by tagpanel://filter event.
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);

  await page.evaluate(() => (window as any).__mock.emit("tagpanel://filter", { tagIds: [1], untaggedOnly: false }));
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.locator("#clip-10")).toBeVisible();

  // Clear filter from active tag bar.
  await page.getByRole("button", { name: "Show all", exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(2);
});

test("clip detail modal supports toggling and creating tags for both text and image clips", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 640 });
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#2563eb"/></svg>',
  }));
  await openApp(page, "flyout", {
    tags: [{ id: 1, name: "Work", color: "#2563eb" }],
    clips: [
      { id: 1, kind: "text", preview: "Short preview", fullText: "Full untruncated clipboard body text", tagIds: [] },
      { id: 2, kind: "image", preview: "Capture", blobHash: "a".repeat(64), width: 200, height: 100, tagIds: [] },
    ],
  });

  // Open detail modal on text clip via right-click -> Details.
  await page.locator("#clip-1").click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Details/ }).click();
  const detail = page.getByRole("dialog", { name: "Details", exact: true });
  await expect(detail).toBeVisible();
  await expect(detail.getByText("Full untruncated clipboard body text")).toBeVisible();

  // Toggle existing tag and create a new tag inside Details modal.
  const workBtn = detail.getByRole("button", { name: /^Work/ });
  await workBtn.click();
  await expect(workBtn).toHaveAttribute("aria-pressed", "true");
  const addInput = detail.getByLabel("Add & assign new tag…");
  await addInput.fill("Meeting Notes");
  await addInput.press("Enter");
  await expect(detail.getByRole("button", { name: /^Meeting Notes/ })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(detail).toHaveCount(0);

  // Open large image preview via right-click -> Preview and toggle tag there too.
  await page.locator("#clip-2").click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Preview/ }).click();
  const preview = page.getByRole("dialog", { name: "Preview", exact: true });
  await expect(preview).toBeVisible();
  const imgWorkBtn = preview.getByRole("button", { name: /^Work/ });
  await imgWorkBtn.click();
  await expect(imgWorkBtn).toHaveAttribute("aria-pressed", "true");
});

test("flyout top filter bar stays on one horizontal line with tag left of pinned and multi-select right of pinned across sizes, zoom, tab modes, and languages", async ({ page }) => {
  const sampleClips = [
    { id: 1, preview: "First sample clip", pinned: true, tagIds: [1] },
    { id: 2, preview: "Second sample clip", pinned: false, tagIds: [] },
  ];
  const sampleTags = [{ id: 1, name: "Work", color: "#2563eb", clipCount: 1 }];

  for (const language of ["en", "ko"] as const) {
    for (const clipboardTabDisplay of ["text", "icon"] as const) {
      for (const fontSize of [13, 20] as const) {
        await openApp(page, "flyout", {
          fontSize,
          clips: sampleClips,
          tags: sampleTags,
          settings: { language, resolvedLanguage: language, clipboardTabDisplay },
        });
        await expect(page.locator("html")).toHaveAttribute("lang", language);

        const tagLabel = language === "ko" ? "태그 필터·관리 팝업 열기" : "Open tag filter & manager popup";
        const pinnedLabel = language === "ko" ? "고정만 보기" : "Pinned only";
        const selectLabel = language === "ko" ? "여러 항목 선택" : "Select multiple";

        for (const viewport of [{ width: 396, height: 616 }, { width: 320, height: 360 }]) {
          await page.setViewportSize(viewport);
          await expect(page.getByRole("option")).toHaveCount(2);
          await expect(page.getByRole("button", { name: tagLabel, exact: true })).toBeVisible();

          const metrics = await page.evaluate(({ tagLabel, pinnedLabel, selectLabel }) => {
            const filters = document.querySelector<HTMLElement>('header [class*="_filters_"]')!;
            const tabs = [...document.querySelectorAll<HTMLElement>('header [role="tab"]')];
            const tagBtn = document.querySelector<HTMLElement>(`header button[aria-label="${tagLabel}"]`)!;
            const pinnedBtn = document.querySelector<HTMLElement>(`header button[role="switch"][title="${pinnedLabel}"]`)!;
            const selectBtn = document.querySelector<HTMLElement>(`header button[aria-label="${selectLabel}"]`)!;
            const rect = (el: HTMLElement) => {
              const r = el.getBoundingClientRect();
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, cy: r.top + r.height / 2 };
            };
            const allControls = [...tabs, tagBtn, pinnedBtn, selectBtn].map(rect);
            return {
              viewport: { width: innerWidth, height: innerHeight },
              docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              filtersOverflow: filters.scrollWidth - filters.clientWidth,
              filtersRect: rect(filters),
              tabs: tabs.map(rect),
              tagBtn: rect(tagBtn),
              pinnedBtn: rect(pinnedBtn),
              selectBtn: rect(selectBtn),
              allControls,
            };
          }, { tagLabel, pinnedLabel, selectLabel });

          const ctx = `${language}/${clipboardTabDisplay}/font${fontSize}/${viewport.width}x${viewport.height}`;
          expect(metrics.docOverflow, `${ctx} docOverflow`).toBeLessThanOrEqual(1);
          expect(metrics.filtersOverflow, `${ctx} filtersOverflow`).toBeLessThanOrEqual(1);
          expect(metrics.tabs, `${ctx} tab count`).toHaveLength(4);

          const baseCy = metrics.allControls[0].cy;
          const maxHeight = Math.max(...metrics.allControls.map((c) => c.height));
          for (const [idx, ctrl] of metrics.allControls.entries()) {
            expect(ctrl.width, `${ctx} ctrl[${idx}] width`).toBeGreaterThan(0);
            expect(ctrl.height, `${ctx} ctrl[${idx}] height`).toBeGreaterThan(0);
            expect(ctrl.left, `${ctx} ctrl[${idx}] left`).toBeGreaterThanOrEqual(0);
            expect(ctrl.right, `${ctx} ctrl[${idx}] right`).toBeLessThanOrEqual(viewport.width + 0.5);
            expect(Math.abs(ctrl.cy - baseCy), `${ctx} ctrl[${idx}] single row alignment`).toBeLessThanOrEqual(4);
          }
          expect(metrics.filtersRect.height, `${ctx} single row height`).toBeLessThanOrEqual(maxHeight + 8);

          // Tabs sit left-to-right, followed by Tag icon, Pinned switch, and Multi-select icon.
          for (let i = 0; i < metrics.tabs.length - 1; i++) {
            expect(metrics.tabs[i].right, `${ctx} tab[${i}] < tab[${i + 1}]`).toBeLessThanOrEqual(metrics.tabs[i + 1].left + 1);
          }
          expect(metrics.tabs[3].right, `${ctx} tabs left of tag icon`).toBeLessThanOrEqual(metrics.tagBtn.left + 1);
          expect(metrics.tagBtn.right, `${ctx} tag icon strictly left of pinned switch`).toBeLessThanOrEqual(metrics.pinnedBtn.left + 1);
          expect(metrics.pinnedBtn.right, `${ctx} multi-select icon strictly right of pinned switch`).toBeLessThanOrEqual(metrics.selectBtn.left + 1);
        }
      }
    }
  }

  // Entering multi-select mode must not shift the clip list vertically (floating fallback or native companion).
  await page.setViewportSize({ width: 396, height: 616 });
  await openApp(page, "flyout", { clips: sampleClips, tags: sampleTags });
  await expect(page.locator("#clip-1")).toBeVisible();
  const topBefore = (await page.locator("#clip-1").boundingBox())!.y;
  await page.getByRole("button", { name: "Select multiple", exact: true }).click();
  await expect(page.getByRole("group", { name: "Batch actions", exact: true })).toBeVisible();
  const topWithFallback = (await page.locator("#clip-1").boundingBox())!.y;
  expect(Math.abs(topWithFallback - topBefore)).toBeLessThanOrEqual(0.5);

  // When native bulkpanel is active, flyout suppresses the fallback bar and still preserves clip position.
  await page.getByRole("button", { name: "Done selecting", exact: true }).first().click();
  await page.evaluate(() => { (window as any).__mock.bulkPanelNative = true; });
  await page.getByRole("button", { name: "Select multiple", exact: true }).click();
  await expect(page.getByRole("group", { name: "Batch actions", exact: true })).toHaveCount(0);
  const topWithNative = (await page.locator("#clip-1").boundingBox())!.y;
  expect(Math.abs(topWithNative - topBefore)).toBeLessThanOrEqual(0.5);
});

test("companion BulkPanel renders selection count, opens inline tag drawer, and dispatches all batch actions cleanly", async ({ page }) => {
  await page.setViewportSize({ width: 260, height: 480 });
  await openApp(page, "bulkpanel", {
    tags: [
      { id: 1, name: "Work", color: "#2563eb", clipCount: 2 },
      { id: 2, name: "Links", color: "#059669", clipCount: 1 },
    ],
    bulkState: {
      active: true,
      count: 3,
      available: 6,
      busy: false,
      selectedIds: [1, 2, 3],
    },
  });

  const actionCalls = () => page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "bulk_panel_action").map((c: any) => c.args),
  );

  await expect(page.getByRole("status")).toHaveText("3 selected");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.bulkPanelFits.length)).toBeGreaterThanOrEqual(1);
  const initialFitHeight = await page.evaluate(() => (window as any).__mock.bulkPanelFits.at(-1).height);

  // Quick selection row and standard batch actions.
  await page.getByRole("button", { name: "Select all loaded", exact: true }).click();
  await page.getByRole("button", { name: "Clear selection", exact: true }).click();
  await page.getByRole("button", { name: "Pin", exact: true }).click();
  await page.getByRole("button", { name: "Unpin", exact: true }).click();
  await page.getByRole("button", { name: "Save as ZIP", exact: true }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();

  // Inline tag drawer opens, requests taller fit, toggles tag add/remove, and creates & assigns a new tag.
  const tagDrawerBtn = page.getByRole("button", { name: /Assign tags/ });
  await tagDrawerBtn.click();
  await expect(tagDrawerBtn).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.bulkPanelFits.at(-1).height)).toBeGreaterThan(initialFitHeight);

  await page.getByRole("button", { name: "Work: Add", exact: true }).click();
  await page.getByRole("button", { name: "Work: Remove", exact: true }).click();
  const quickTagInput = page.getByLabel("Add & assign new tag…");
  await quickTagInput.fill("Urgent");
  await quickTagInput.press("Enter");
  await expect(quickTagInput).toHaveValue("");

  // First Escape closes the tag drawer without dismissing the panel.
  await page.keyboard.press("Escape");
  await expect(tagDrawerBtn).toHaveAttribute("aria-expanded", "false");

  // Done button dispatches done.
  await page.getByRole("button", { name: "Done selecting", exact: true }).last().click();

  expect(await actionCalls()).toEqual([
    { action: "all", tagId: null, assigned: null, tagName: null },
    { action: "clear", tagId: null, assigned: null, tagName: null },
    { action: "pin", tagId: null, assigned: null, tagName: null },
    { action: "unpin", tagId: null, assigned: null, tagName: null },
    { action: "zip", tagId: null, assigned: null, tagName: null },
    { action: "delete", tagId: null, assigned: null, tagName: null },
    { action: "tagToggle", tagId: 1, assigned: true, tagName: null },
    { action: "tagToggle", tagId: 1, assigned: false, tagName: null },
    { action: "tagCreateAndAssign", tagId: null, assigned: null, tagName: "Urgent" },
    { action: "done", tagId: null, assigned: null, tagName: null },
  ]);

  // Live state update to 0 selected disables selection-dependent buttons cleanly.
  await page.evaluate(() => {
    (window as any).__mock.emit("bulkpanel://state", {
      active: true,
      count: 0,
      available: 6,
      busy: false,
      selectedIds: [],
    });
  });
  await expect(page.getByRole("status")).toHaveText("0 selected");
  await expect(page.getByRole("button", { name: "Pin", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Unpin", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Save as ZIP", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Select all loaded", exact: true })).toBeEnabled();
});

test("companion BulkPanel in Korean Paper Desk (and all themes) fits 276x368 with zero button clipping or label truncation", async ({ page }) => {
  await page.setViewportSize({ width: 276, height: 368 });
  await openApp(page, "bulkpanel", {
    theme: "paper",
    settings: { language: "ko", resolvedLanguage: "ko" },
    bulkState: { active: true, count: 50, available: 50, busy: false, selectedIds: [1, 2, 3] },
  });

  await expect(page.getByRole("status")).toHaveText("50개 선택됨");
  const allLoadedBtn = page.getByRole("button", { name: "불러온 항목 모두 선택", exact: true });
  const clearBtn = page.getByRole("button", { name: "모두 해제", exact: true });
  const tagBtn = page.getByRole("button", { name: /태그 지정/ });
  const pinBtn = page.getByRole("button", { name: "고정", exact: true });
  const unpinBtn = page.getByRole("button", { name: "고정 해제", exact: true });
  const zipBtn = page.getByRole("button", { name: "ZIP으로 저장", exact: true });
  const deleteBtn = page.getByRole("button", { name: "삭제", exact: true });
  const doneBtn = page.getByRole("button", { name: "선택 끝내기", exact: true }).last();

  for (const btn of [allLoadedBtn, clearBtn, tagBtn, pinBtn, unpinBtn, zipBtn, deleteBtn, doneBtn]) {
    await expect(btn).toBeVisible();
    await expect(btn).toBeEnabled();
  }

  const layout = await page.evaluate(() => {
    const actions = document.querySelector<HTMLElement>("[data-bulk-actions]")!;
    const quickButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-bulk-panel] [class*="_quickRow_"] button')];
    const deleteEl = [...document.querySelectorAll<HTMLButtonElement>("[data-bulk-actions] button")]
      .find((b) => b.textContent?.includes("삭제"))!;
    const delRect = deleteEl.getBoundingClientRect();
    const actRect = actions.getBoundingClientRect();
    return {
      actionsScrollHeight: actions.scrollHeight,
      actionsClientHeight: actions.clientHeight,
      deleteBottom: delRect.bottom,
      actionsBottom: actRect.bottom,
      viewportHeight: window.innerHeight,
      quickOverflows: quickButtons.map((btn) => ({
        text: btn.textContent?.trim() ?? "",
        scrollWidth: btn.scrollWidth,
        clientWidth: btn.clientWidth,
      })),
    };
  });

  expect(layout.actionsScrollHeight).toBeLessThanOrEqual(layout.actionsClientHeight + 1);
  expect(layout.deleteBottom).toBeLessThanOrEqual(layout.actionsBottom + 1);
  expect(layout.deleteBottom).toBeLessThanOrEqual(layout.viewportHeight);
  expect(layout.quickOverflows).toHaveLength(2);
  for (const btn of layout.quickOverflows) {
    expect(btn.scrollWidth, `button "${btn.text}" must not truncate`).toBeLessThanOrEqual(btn.clientWidth + 1);
  }

  await pinBtn.click();
  await deleteBtn.click();
  await doneBtn.click();

  const dispatched = await page.evaluate(() =>
    (window as any).__mock.calls.filter((c: any) => c.cmd === "bulk_panel_action").map((c: any) => c.args.action),
  );
  expect(dispatched).toEqual(["pin", "delete", "done"]);

  // Verify zero vertical clipping or horizontal truncation across the remaining themes too.
  for (const theme of ["fluent", "neon", "aurora", "pop"] as const) {
    await openApp(page, "bulkpanel", {
      theme,
      settings: { language: "ko", resolvedLanguage: "ko" },
      bulkState: { active: true, count: 50, available: 50, busy: false, selectedIds: [1, 2, 3] },
    });
    await expect(page.getByRole("status")).toHaveText("50개 선택됨");
    const check = await page.evaluate(() => {
      const actions = document.querySelector<HTMLElement>("[data-bulk-actions]")!;
      const quickButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-bulk-panel] [class*="_quickRow_"] button')];
      return {
        scrollHeight: actions.scrollHeight,
        clientHeight: actions.clientHeight,
        quick: quickButtons.map((b) => ({ text: b.textContent?.trim(), sw: b.scrollWidth, cw: b.clientWidth })),
      };
    });
    expect(check.scrollHeight, `${theme} vertical clipping`).toBeLessThanOrEqual(check.clientHeight + 1);
    for (const q of check.quick) {
      expect(q.sw, `${theme} "${q.text}" overflow`).toBeLessThanOrEqual(q.cw + 1);
    }
  }
});

test("TagPanel refreshes tags on window focus and renders a single focus border on search input", async ({ page }) => {
  await page.setViewportSize({ width: 284, height: 440 });
  await openApp(page, "tagpanel", {
    theme: "paper",
    settings: { language: "ko", resolvedLanguage: "ko" },
    tags: [{ id: 1, name: "업무", color: "#2563eb", clipCount: 1 }],
  });

  const search = page.getByLabel("태그 검색…");
  await search.focus();
  const inputOutline = await search.evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(inputOutline).toBe("none");

  // Mutate tags in backend state and trigger window focus to verify live sync.
  await page.evaluate(() => {
    (window as any).__mock.tags.push({ id: 2, name: "참고", color: "#059669", sortOrder: 1, clipCount: 0 });
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByRole("checkbox", { name: /참고/ })).toBeVisible();
});
