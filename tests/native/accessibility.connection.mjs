import { connectRaw } from "./cdp-raw.mjs";

// Raw CDP never enables a focus/visibility override. A fresh native profile and
// raw launcher are required to avoid a preceding Playwright attachment.
export async function connectNative(port) {
  const browser = await connectRaw(`http://127.0.0.1:${port}`);
  const focusObservation = [];
  for (const page of browser.contexts().flatMap((context) => context.pages())) {
    const state = await page.evaluate(() => ({ label: window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? null,
      hidden: document.hidden, hasFocus: document.hasFocus() }));
    if (typeof state.hidden !== "boolean" || typeof state.hasFocus !== "boolean") {
      throw new Error("Native raw focus observation self-test failed");
    }
    focusObservation.push({ state, transport: "raw CDP", focusEmulationCommandsSent: false,
      observationSelfTest: true, limitation: "Debugger attachment is present; this helper does not enable or modify focus/visibility emulation." });
  }
  return { browser, focusObservation };
}
