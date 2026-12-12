// Read-only status/trace evidence for one explicitly identified validation instance.
// The optional finish label stops only our event observer, never the application.
import { connectNative } from "./accessibility.connection.mjs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const [configFile, pidText, outputPrefix, finishLabel] = process.argv.slice(2);
if (!configFile || !pidText || !outputPrefix) throw new Error("Usage: accessibility.inspect.mjs CONFIG PID OUTPUT_PREFIX [FINISH_OBSERVER_LABEL]");
const config = JSON.parse((await readFile(configFile, "utf8")).replace(/^\uFEFF/, ""));
const normalize = (value) => path.resolve(value.replace(/^\\\\\?\\/, "")).replace(/[\\/]+$/, "").toLowerCase();
const dataDir = config.dataDir ?? path.join(config.profileRoot, "appdata", "PebbleNote");
if (await readFile(path.join(config.profileRoot, ".pebblenote-validation"), "utf8") !== "PebbleNote native validation\n") throw new Error("Missing exact validation marker");
const { browser, focusObservation } = await connectNative(config.cdpPort);
const pages = [];
for (const page of browser.contexts().flatMap((context) => context.pages())) {
  const label = await page.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label).catch(() => null);
  if (label) pages.push({ page, label });
}
if (!pages.length) throw new Error("No native Tauri page");
const status = await pages[0].page.evaluate(() => window.__TAURI_INTERNALS__.invoke("validation_control", { action: "status" }));
if (status.pid !== Number(pidText) || normalize(status.profileRoot) !== normalize(config.profileRoot)
  || normalize(status.dataDir) !== normalize(dataDir) || status.capturePaused !== true) throw new Error("PID/profile/paused validation failed");
const windows = [];
for (const { page, label } of pages) {
  windows.push({ label, ...await page.evaluate(() => ({ title: document.title, userAgent: navigator.userAgent,
    devicePixelRatio, innerWidth, innerHeight, forcedColors: matchMedia("(forced-colors: active)").matches,
    focus: { tag: document.activeElement?.tagName, role: document.activeElement?.getAttribute("role"),
      label: document.activeElement?.getAttribute("aria-label"), activeDescendant: document.activeElement?.getAttribute("aria-activedescendant") },
    inputs: [...document.querySelectorAll("input")].slice(0, 16).map((input) => ({ label: input.getAttribute("aria-label"), value: input.value.slice(-160) })),
    editorText: document.querySelector(".tiptap")?.textContent?.slice(-200),
    selectedOptions: [...document.querySelectorAll('[role="option"][aria-selected="true"]')].map((option) => option.textContent?.slice(0, 160)),
  })) });
  if (finishLabel === label) await page.evaluate(() => window.__ar12NativeMonitor?.finish());
}
const trace = await pages[0].page.evaluate(() => window.__TAURI_INTERNALS__.invoke("validation_control", { action: "trace" }));
const output = path.resolve(outputPrefix);
await mkdir(path.dirname(output), { recursive: true });
await writeFile(`${output}.state.json`, JSON.stringify({ at: new Date().toISOString(), status, windows, focusObservation }, null, 2) + "\n");
await writeFile(`${output}.trace.json`, JSON.stringify(trace, null, 2) + "\n");
console.log(JSON.stringify({ pid: status.pid, capturePaused: status.capturePaused, output, windows }));
// Disconnect only this client; never Browser.close against the native application.
process.exit(0);
