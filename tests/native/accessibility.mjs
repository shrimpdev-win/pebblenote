/**
 * Instrument a real, isolated Tauri WebView2 window for native accessibility/IME QA.
 * UI input must be performed with @oai/sky; this script does not synthesize input.
 *
 * node tests/native/accessibility.mjs --port 9223 --profile C:\temp\validation --label flyout --out docs/evidence/ar12-native-flyout --seconds 180
 *
 * Before attaching listeners, app_info.dataDir MUST equal the explicitly supplied
 * validation profile. No default/user profile is accepted. Output includes trusted
 * event flags and composition data, plus the WebView's Chromium accessibility tree.
 * Windows UIA / Narrator evidence is collected separately through @oai/sky.
 */
import { connectNative } from "./accessibility.connection.mjs";
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i], process.argv[i + 1]);
const port = Number(args.get("--port"));
const expectedProfile = args.get("--profile");
const label = args.get("--label");
const output = path.resolve(args.get("--out") ?? "docs/evidence/ar12-native-session");
const seconds = Number(args.get("--seconds") ?? "120");
if (!Number.isInteger(port) || port < 1024 || !expectedProfile || !label || !Number.isFinite(seconds) || seconds < 1 || seconds > 900) {
  throw new Error("Required: --port PORT --profile EXACT_ISOLATED_DATA_DIR --label WINDOW_LABEL [--out PREFIX] [--seconds 1..900]");
}
const normalize = (value) => path.resolve(value.replace(/^\\\\\?\\/, "")).replace(/[\\/]+$/, "").toLowerCase();
const { browser, focusObservation } = await connectNative(port);
const candidates = [];
for (const page of browser.contexts().flatMap((context) => context.pages())) {
  const metadata = await page.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label).catch(() => null);
  if (metadata === label) candidates.push(page);
}
if (candidates.length !== 1) throw new Error(`Expected exactly one native window labeled ${label}; found ${candidates.length}`);
const page = candidates[0];
const info = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("app_info"));
if (normalize(info.dataDir) !== normalize(expectedProfile)) throw new Error("Refusing to inspect a native app outside the explicitly named validation profile");
await mkdir(path.dirname(output), { recursive: true });
const prefix = "AR12_NATIVE_EVENT:";
let writeQueue = Promise.resolve();
let stop;
let nativeWindowClosed = false;
const counters = { events: 0, trustedComposition: 0, composingKeys: 0, ime229Keys: 0, ipcInvocations: 0 };
await writeFile(`${output}.events.jsonl`, "");
page.on("close", () => {
  nativeWindowClosed = true;
  writeQueue = writeQueue.then(() => appendFile(`${output}.events.jsonl`, JSON.stringify({ at: Date.now(), type: "native-window-closed" }) + "\n"));
  stop?.();
});
page.on("console", (message) => {
  const text = message.text();
  if (!text.startsWith(prefix)) return;
  const event = JSON.parse(text.slice(prefix.length));
  counters.events++;
  if (event.type.startsWith("composition") && event.isTrusted) counters.trustedComposition++;
  if (event.type === "keydown" && event.isComposing && event.isTrusted) counters.composingKeys++;
  if (event.type === "keydown" && event.keyCode === 229 && event.isTrusted) counters.ime229Keys++;
  if (event.type === "ipc") counters.ipcInvocations++;
  writeQueue = writeQueue.then(() => appendFile(`${output}.events.jsonl`, JSON.stringify(event) + "\n"));
  if (event.type === "observer-stop") stop?.();
});
await page.evaluate((prefix) => {
  window.__ar12NativeMonitor?.stop();
  const names = ["compositionstart", "compositionupdate", "compositionend", "keydown", "keyup", "beforeinput", "input", "focusin", "focusout"];
  // Tauri's invoke property is non-writable. Observe the real custom-protocol
  // transport; do not substitute commands, promises, or response bodies.
  const originalFetch = window.fetch;
  const observedCommands = new Set();
  const observedFetch = function(resource, options) {
    try {
      const url = new URL(typeof resource === "string" ? resource : resource.url ?? String(resource), location.href);
      if (url.hostname === "ipc.localhost") {
        const command = decodeURIComponent(url.pathname).replace(/^\//, "");
        const args = typeof options?.body === "string" ? JSON.parse(options.body) : null;
        observedCommands.add(command);
        console.log(prefix + JSON.stringify({ at: Date.now(), type: "ipc", command, id: args?.id }));
      }
    } catch { /* Observation failure must not change production IPC. */ }
    return originalFetch.call(this, resource, options);
  };
  window.fetch = observedFetch;
  const handler = (event) => {
    const target = event.target;
    console.log(prefix + JSON.stringify({ at: Date.now(), type: event.type, isTrusted: event.isTrusted, key: event.key, code: event.code, keyCode: event.keyCode, isComposing: event.isComposing, data: event.data, inputType: event.inputType, target: { tag: target?.tagName, role: target?.getAttribute?.("role"), label: target?.getAttribute?.("aria-label"), placeholder: target?.getAttribute?.("placeholder"), activeDescendant: target?.getAttribute?.("aria-activedescendant"), value: typeof target?.value === "string" ? target.value.slice(-120) : target?.isContentEditable ? target.textContent?.slice(-120) : undefined } }));
  };
  for (const name of names) window.addEventListener(name, handler, true);
  window.__ar12NativeMonitor = { transportStatus() {
    return { fetchInstalled: window.fetch === observedFetch, appInfoObserved: observedCommands.has("app_info") };
  }, finish() {
    // End only the observer; this is never counted as an OS/input event.
    console.log(prefix + JSON.stringify({ at: Date.now(), type: "observer-stop" }));
  }, stop() {
    for (const name of names) window.removeEventListener(name, handler, true);
    if (window.fetch === observedFetch) window.fetch = originalFetch;
    delete window.__ar12NativeMonitor;
  } };
}, prefix);
await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("app_info"));
const transportObservation = await page.evaluate(() => window.__ar12NativeMonitor.transportStatus());
if (!transportObservation.fetchInstalled || !transportObservation.appInfoObserved) {
  await page.evaluate(() => window.__ar12NativeMonitor?.stop());
  throw new Error("Native IPC observer self-test failed; IPC absence cannot be interpreted as a pass");
}
const cdp = page;
const environment = await page.evaluate(() => ({ userAgent: navigator.userAgent, language: navigator.language, devicePixelRatio, innerWidth, innerHeight, zoom: document.documentElement.style.zoom, forcedColors: matchMedia("(forced-colors: active)").matches, theme: document.documentElement.dataset.theme, skin: document.documentElement.dataset.skin, documentTitle: document.title }));
await writeFile(`${output}.environment.json`, JSON.stringify({ label, app: info, runtimeVersion: browser.version(), environment, transportObservation, focusObservation, collectedAt: new Date().toISOString() }, null, 2));
await writeFile(`${output}.ax-before.json`, JSON.stringify(await cdp.send("Accessibility.getFullAXTree"), null, 2));
console.log(JSON.stringify({ ready: true, label, output, seconds, environment }));
const stopped = new Promise((resolve) => { stop = resolve; });
const timer = setTimeout(stop, seconds * 1000);
process.on("SIGINT", stop);
await stopped;
clearTimeout(timer);
await page.evaluate(() => window.__ar12NativeMonitor?.stop()).catch(() => {});
const finalTree = await cdp.send("Accessibility.getFullAXTree").catch((error) => ({ unavailable: String(error), nativeWindowClosed }));
await writeFile(`${output}.ax-after.json`, JSON.stringify(finalTree, null, 2));
await writeQueue;
await writeFile(`${output}.summary.json`, JSON.stringify({ ...counters, transportObservation, nativeWindowClosed, endedAt: new Date().toISOString(), note: "Trusted native composition is necessary evidence, not an automatic behavior PASS; correlate with keyboard actions and resulting UI." }, null, 2));
browser.disconnect();
console.log(JSON.stringify({ complete: true, ...counters, nativeWindowClosed, output }));
// End only this observer client. Do not issue Browser.close against the native app.
process.exit(0);
