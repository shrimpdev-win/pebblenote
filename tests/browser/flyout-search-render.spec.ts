import { expect, test } from "@playwright/test";
import { openApp } from "./mock";

test("search keeps settled cards and image nodes mounted while making stale rows inert", async ({ page }, testInfo) => {
  const hash = "d".repeat(64);
  await page.route("http://mmblob.localhost/**", (route) => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#36bd74"/></svg>',
  }));
  await openApp(page, "flyout", {
    clips: Array.from({ length: 50 }, (_, index) => ({
      id: index + 1, preview: `Image ${index + 1}`, kind: "image", blobHash: hash,
    })),
  });
  await expect(page.getByRole("option")).toHaveCount(50);
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-busy", "false");
  await page.evaluate(async () => {
    const target = window as any;
    const rows = await target.__TAURI_INTERNALS__.invoke("clips_list", { query: { query: "", tab: "all", offset: 0, limit: 51 } });
    const probe = target.__renderProbe = {
      card: document.getElementById("clip-1"), image: document.querySelector("#clip-1 img"),
      rows, addedCards: 0, removedCards: 0,
    };
    new MutationObserver((records) => {
      for (const record of records) {
        for (const [nodes, key] of [[record.addedNodes, "addedCards"], [record.removedNodes, "removedCards"]] as const) {
          for (const node of nodes) {
            if (!(node instanceof Element)) continue;
            probe[key] += Number(node.matches('[role="option"]')) + node.querySelectorAll('[role="option"]').length;
          }
        }
      }
    }).observe(document.getElementById("clip-list")!, { childList: true, subtree: true });
    target.__mock.holdLists = true;
  });
  await page.getByRole("combobox").fill("Image");
  await expect.poll(() => page.evaluate(() => (window as any).__mock.pendingLists.length)).toBe(1);
  await expect(page.getByRole("option")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+p");
  const pending = await page.evaluate(() => {
    const target = window as any;
    const probe = target.__renderProbe;
    return {
      cardPreserved: probe.card === document.getElementById("clip-1"),
      imagePreserved: probe.image === document.querySelector("#clip-1 img"),
      addedCards: probe.addedCards, removedCards: probe.removedCards,
      actions: target.__mock.calls.filter((call: any) => ["clip_paste", "clip_pin"].includes(call.cmd)),
    };
  });
  await testInfo.attach("search-dom-mutations.json", { body: JSON.stringify(pending, null, 2), contentType: "application/json" });
  expect(pending).toEqual({ cardPreserved: true, imagePreserved: true, addedCards: 0, removedCards: 0, actions: [] });
  await page.evaluate(() => {
    const target = window as any;
    target.__mock.holdLists = false;
    target.__mock.pendingLists.shift().resolve(target.__renderProbe.rows);
  });
  await expect(page.getByRole("option")).toHaveCount(50);
  await expect(page.getByRole("listbox")).toHaveAttribute("aria-busy", "false");
  expect(await page.evaluate(() => {
    const probe = (window as any).__renderProbe;
    return { cardPreserved: probe.card === document.getElementById("clip-1"),
      imagePreserved: probe.image === document.querySelector("#clip-1 img"),
      addedCards: probe.addedCards, removedCards: probe.removedCards };
  })).toEqual({ cardPreserved: true, imagePreserved: true, addedCards: 0, removedCards: 0 });
});
