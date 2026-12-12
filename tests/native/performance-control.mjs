// Native performance owner only. Never terminates processes forcibly or touches clipboard.
import { connectPerformance } from './performance-raw-adapter.mjs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const [configFile, expectedPidText, action] = process.argv.slice(2);
if (!configFile || !expectedPidText || !['show_flyout', 'hide', 'quit'].includes(action)) throw new Error('Usage: performance-control.mjs CONFIG PID show_flyout|hide|quit');
const normalize = (value) => path.resolve(value.replace(/^\\\\\?\\/, '')).toLowerCase();
const config = JSON.parse(await readFile(configFile, 'utf8'));
if (await readFile(path.join(config.profileRoot, '.pebblenote-validation'), 'utf8') !== 'PebbleNote native validation\n') throw new Error('Missing exact validation marker');
const browser = await connectPerformance(`http://127.0.0.1:${config.cdpPort}`);
const pages = browser.contexts().flatMap((context) => context.pages());
let page;
for (const candidate of pages) if (await candidate.evaluate(() => window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label === 'flyout').catch(() => false)) page = candidate;
if (!page) throw new Error('No validation flyout');
const invoke = (command, args) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
const status = await invoke('validation_control', { action: 'status' });
if (status.pid !== Number(expectedPidText) || normalize(status.profileRoot) !== normalize(config.profileRoot) || normalize(status.dataDir) !== normalize(config.dataDir) || status.capturePaused !== true) throw new Error('PID/profile/paused validation failed');
let callError = null;
try { await invoke(action === 'hide' ? 'flyout_hide' : 'validation_control', action === 'hide' ? {} : { action }); }
catch (error) { if (action !== 'quit') throw error; callError = error.message; }
if (action === 'quit') {
  const deadline = Date.now() + 35_000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    try { process.kill(status.pid, 0); } catch { alive = false; }
    if (alive) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (alive) throw new Error('Graceful shutdown did not complete; no forced termination attempted');
  let cdpClosed = false;
  while (!cdpClosed && Date.now() < deadline) {
    try { await fetch(`http://127.0.0.1:${config.cdpPort}/json/version`, { signal: AbortSignal.timeout(500) }); }
    catch { cdpClosed = true; }
    if (!cdpClosed) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!cdpClosed) throw new Error('Owned root exited but CDP is still occupied; no forced termination attempted');
  console.log(JSON.stringify({ action, pid: status.pid, profileRoot: status.profileRoot, exited: true, cdpClosed, callError }));
} else {
  console.log(JSON.stringify({ action, before: status, after: await invoke('validation_control', { action: 'status' }) }));
}
// Disconnect this client only; never send Browser.close to the embedded runtime.
process.exit(0);
