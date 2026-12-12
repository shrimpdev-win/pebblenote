// Minimal visible-input/polling helpers over raw CDP. No Playwright connection or
// Emulation commands: preserve the app's native visibility/focus state.
import { connectRaw } from './cdp-raw.mjs';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function connectPerformance(endpoint) {
  const browser = await connectRaw(endpoint);
  const wrapped = new WeakSet();
  const wrap = () => {
    for (const page of browser.contexts().flatMap((context) => context.pages())) {
      if (wrapped.has(page)) continue;
      wrapped.add(page);
      page.waitForFunction = async (fn, arg, options = {}) => {
        const deadline = Date.now() + (options.timeout ?? 10000);
        do {
          if (await page.evaluate(fn, arg)) return;
          await pause(16);
        } while (Date.now() < deadline);
        throw new Error('Raw CDP predicate timeout');
      };
      page.locator = (selector) => ({
        waitFor: () => page.waitForFunction((selector) => Boolean(document.querySelector(selector)), selector),
        count: () => page.evaluate((selector) => document.querySelectorAll(selector).length, selector),
        fill: async (value) => {
          await page.evaluate((selector) => {
            const input = document.querySelector(selector);
            if (!(input instanceof HTMLInputElement)) throw new Error('Expected a real search input');
            input.focus();
            input.select();
          }, selector);
          if (value) await page.send('Input.insertText', { text: value });
          else {
            await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
          }
        },
      });
    }
  };
  wrap();
  const refresh = browser.refreshPages.bind(browser);
  browser.refreshPages = async () => { const result = await refresh(); wrap(); return result; };
  return browser;
}
