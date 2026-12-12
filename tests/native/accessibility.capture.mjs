// Read-only capture of actual WebView2 content. This is not an OS/window-frame
// screenshot and must never be used to manufacture native click coordinates.
import { connectNative } from "./accessibility.connection.mjs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const [configFile, pidText, label, outputPrefix] = process.argv.slice(2);
if (!configFile || !pidText || !label || !outputPrefix) throw new Error("Usage: accessibility.capture.mjs CONFIG PID LABEL OUTPUT_PREFIX");
const config = JSON.parse((await readFile(configFile, "utf8")).replace(/^\uFEFF/, ""));
const normalize = (value) => path.resolve(value.replace(/^\\\\\?\\/, "")).replace(/[\\/]+$/, "").toLowerCase();
if (await readFile(path.join(config.profileRoot, ".pebblenote-validation"), "utf8") !== "PebbleNote native validation\n") throw new Error("Missing exact validation marker");
const { browser, focusObservation } = await connectNative(config.cdpPort);
const candidates = [];
for (const page of browser.contexts().flatMap((context) => context.pages())) {
  if (await page.evaluate((label) => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === label, label).catch(() => false)) candidates.push(page);
}
if (candidates.length !== 1) throw new Error("Expected exactly one validation WebView label");
const page = candidates[0];
const status = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("validation_control", { action: "status" }));
const instance = JSON.parse(await readFile(path.join(config.profileRoot, "instance.json"), "utf8"));
if (status.pid !== Number(pidText) || instance.pid !== status.pid || normalize(status.profileRoot) !== normalize(config.profileRoot)
  || normalize(status.dataDir) !== normalize(config.dataDir) || status.capturePaused !== true) throw new Error("PID/profile/paused validation failed");
const environment = await page.evaluate(() => ({ userAgent: navigator.userAgent, devicePixelRatio, innerWidth, innerHeight,
  forcedColors: matchMedia("(forced-colors: active)").matches, theme: document.documentElement.dataset.theme,
  bodyFontSize: getComputedStyle(document.body).fontSize }));
const output = path.resolve(outputPrefix);
await mkdir(path.dirname(output), { recursive: true });
const capture = await page.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false }, 15_000);
const image = Buffer.from(capture.data, "base64");
await writeFile(`${output}.png`, image);
const report = { at: new Date().toISOString(), pid: status.pid, label, capturePaused: status.capturePaused,
  exeSha256: instance.exeSha256, runtimeVersion: browser.version(), method: "CDP Page.screenshot of actual WebView2 viewport; not physical desktop or native window frame",
  usedForNativeClickCoordinates: false, environment, focusObservation, pngBytes: image.length, output: `${output}.png` };
await writeFile(`${output}.json`, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report));
process.exit(0);
