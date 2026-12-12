// Explicit native-validation setup/probes. This is not OS keyboard/mouse input;
// results must be distinguished from the actual gestures performed with @oai/sky.
import { connectNative } from "./accessibility.connection.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";

const [configFile, pidText, action, label, x, y] = process.argv.slice(2);
if (!configFile || !pidText || !["identify", "position", "popup_tray", "show_flyout", "pin_flyout", "open_settings", "open_library", "show_note", "quit"].includes(action)) {
  throw new Error("Usage: accessibility.probe.mjs CONFIG PID identify|show_flyout|popup_tray|position|open_settings|open_library|show_note|quit [LABEL_OR_FIXTURE_ID] [X Y]");
}
const config = JSON.parse((await readFile(configFile, "utf8")).replace(/^\uFEFF/, ""));
const normalize = (value) => path.resolve(value.replace(/^\\\\\?\\/, "")).replace(/[\\/]+$/, "").toLowerCase();
const dataDir = config.dataDir ?? path.join(config.profileRoot, "appdata", "PebbleNote");
if (await readFile(path.join(config.profileRoot, ".pebblenote-validation"), "utf8") !== "PebbleNote native validation\n") throw new Error("Missing exact validation marker");
const { browser, focusObservation } = await connectNative(config.cdpPort);
let page;
for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
  if (await candidate.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === "flyout").catch(() => false)) page = candidate;
}
if (!page) throw new Error("No validation flyout");
const invoke = (args) => page.evaluate((args) => window.__TAURI_INTERNALS__.invoke("validation_control", args), args);
const status = await invoke({ action: "status" });
if (status.pid !== Number(pidText) || normalize(status.profileRoot) !== normalize(config.profileRoot)
  || normalize(status.dataDir) !== normalize(dataDir) || status.capturePaused !== true) throw new Error("PID/profile/paused validation failed");
if (label && action !== "show_note" && !status.windowLabels.includes(label)) throw new Error("Unknown validation window label");
let marker = label;
if (action === "position") {
  const coordinates = [Number(x), Number(y)];
  if (!label || coordinates.some((value) => !Number.isInteger(value) || Math.abs(value) > 100_000)) throw new Error("Explicit bounded integer position required");
  marker = JSON.stringify([label, ...coordinates]);
}
let result;
if (action === "pin_flyout") {
  result = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("flyout_set_pinned", { pinned: true }));
  await invoke({ action: "show_flyout" });
} else if (action === "open_settings" || action === "open_library") {
  result = await page.evaluate((panel) => window.__TAURI_INTERNALS__.invoke("open_panel", { panel }), action.slice(5));
  await invoke({ action: "identify" });
} else if (action === "show_note") {
  const id = Number(label);
  if (![1, 2].includes(id)) throw new Error("Only the two explicit native UI fixture notes are supported");
  result = await page.evaluate((id) => window.__TAURI_INTERNALS__.invoke("note_show", { id }), id);
  await invoke({ action: "identify" });
} else if (action === "quit") {
  let callError = null;
  try { result = await invoke({ action }); } catch (error) { callError = String(error); }
  const deadline = Date.now() + 35_000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    try { process.kill(status.pid, 0); } catch (error) { if (error.code === "ESRCH") alive = false; else throw error; }
    if (alive) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (alive) throw new Error("Owned native graceful quit did not finish; no forced termination attempted");
  console.log(JSON.stringify({ action, pid: status.pid, exited: true, callError, scope: "Actual lifecycle via validation IPC; not a keyboard/menu gesture", focusObservation }));
  process.exit(0);
} else result = await invoke({ action, marker });
console.log(JSON.stringify({ action, marker, result, status: await invoke({ action: "status" }), focusObservation }));
process.exit(0);
