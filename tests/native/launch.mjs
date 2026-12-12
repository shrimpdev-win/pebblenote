// Launch only the explicitly isolated native-validation build; never attach to a user profile.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { chromium } from "@playwright/test";

const configPath = process.argv[2];
if (!configPath) throw new Error("Usage: node tests/native/launch.mjs CONFIG.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
if (!path.isAbsolute(config.profileRoot) || !path.isAbsolute(config.exe) || !Number.isInteger(config.cdpPort)) {
  throw new Error("Explicit absolute profileRoot/exe and integer cdpPort required");
}
const root = path.resolve(config.profileRoot);
const dataDir = path.join(root, "appdata", "PebbleNote");
if (config.dataDir && path.resolve(config.dataDir).toLowerCase() !== dataDir.toLowerCase()) throw new Error("Unexpected dataDir");
fs.mkdirSync(path.join(root, "appdata"), { recursive: true });
fs.mkdirSync(path.join(root, "webview"), { recursive: true });
const marker = path.join(root, ".pebblenote-validation");
if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8") !== "PebbleNote native validation\n") throw new Error("Foreign profile marker");
fs.writeFileSync(marker, "PebbleNote native validation\n");
try {
  const existing = await fetch(`http://127.0.0.1:${config.cdpPort}/json/version`, { signal: AbortSignal.timeout(500) });
  if (existing.ok) throw new Error("CDP port already occupied; stop the owned instance first");
} catch (error) { if (error.message.includes("already occupied")) throw error; }
const env = { ...process.env, ...config.env,
  APPDATA: path.join(root, "appdata"), WEBVIEW2_USER_DATA_FOLDER: path.join(root, "webview"),
  PEBBLENOTE_VALIDATION_ROOT: root,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${config.cdpPort}` };
const log = fs.openSync(path.join(root, "process.log"), "a");
const startedAt = new Date().toISOString();
const child = spawn(config.exe, [], { env, windowsHide: true, detached: true, stdio: ["ignore", log, log] });
child.unref();
fs.closeSync(log);
let browser;
for (let attempt = 0; attempt < 300; attempt++) {
  try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${config.cdpPort}`, { timeout: 500 }); break; }
  catch { await new Promise(resolve => setTimeout(resolve, 100)); }
}
if (!browser) throw new Error(`Native CDP did not start; inspect ${path.join(root, "process.log")}`);
let status;
for (let attempt = 0; attempt < 100; attempt++) {
  for (const page of browser.contexts().flatMap(c => c.pages())) {
    status = await page.evaluate(() => window.__TAURI_INTERNALS__?.invoke("validation_control", { action: "status" })).catch(() => undefined);
    if (status) break;
  }
  if (status) break;
  await new Promise(resolve => setTimeout(resolve, 100));
}
if (!status || path.resolve(status.dataDir).toLowerCase() !== dataDir.toLowerCase() || !status.capturePaused) {
  throw new Error("Validation instance did not confirm isolated storage and paused capture");
}
const instance = { ...status, exe: config.exe, startedAt,
  exeSha256: crypto.createHash("sha256").update(fs.readFileSync(config.exe)).digest("hex"), cdpPort: config.cdpPort };
fs.writeFileSync(path.join(root, "instance.json"), JSON.stringify(instance, null, 2) + "\n");
process.stdout.write(JSON.stringify(instance, null, 2) + "\n");
// Drop only this CDP client by exiting; do not send Browser.close to the owned native app.
process.exit(0);
