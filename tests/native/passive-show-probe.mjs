import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.argv[2]);
const evidenceDir = path.resolve(process.argv[3]);
assert(process.platform === 'win32' && process.arch === 'x64');
assert(root.startsWith(path.resolve(here, '../../test-results/native') + path.sep));
await fs.mkdir(root); await fs.mkdir(evidenceDir);
await fs.writeFile(path.join(root, '.pebblenote-validation'), 'PebbleNote native validation\n', { flag: 'wx' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, description, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = fn(); if (result) return result; await sleep(20); }
  throw new Error(`${description} timed out`);
}
const sessions = [];
async function start(role, mode = 'none') {
  const prefix = role === 'sentinel' ? 'sentinel' : mode;
  if (role !== 'compile') await fs.writeFile(path.join(root, `${prefix}.control.txt`), '', { flag: 'wx' });
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'passive-show-probe.ps1'), '-Root', root, '-Role', role, '-Mode', mode], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const session = { child, role, mode, prefix, rows: [], stderr: '', buffer: '', exitCode: undefined };
  child.stdout.on('data', (data) => {
    session.buffer += data.toString('utf8'); let end;
    while ((end = session.buffer.indexOf('\n')) >= 0) {
      const line = session.buffer.slice(0, end).trim(); session.buffer = session.buffer.slice(end + 1);
      if (line) { try { session.rows.push(JSON.parse(line)); } catch { session.stderr += line; } }
    }
  });
  child.stderr.on('data', (data) => { session.stderr += data.toString('utf8'); });
  child.on('exit', (code) => { session.exitCode = code; });
  child.on('error', (error) => { session.stderr += String(error); session.exitCode = -1; });
  sessions.push(session); return session;
}
async function command(session, line) { await fs.appendFile(path.join(root, `${session.prefix}.control.txt`), line + '\n'); }
async function ready(session) {
  return until(() => {
    if (session.exitCode !== undefined) throw new Error(`${session.role} ${session.mode} ended before ready: ${session.stderr}`);
    return session.rows.find((r) => r.event === 'ready');
  }, `${session.role} ready`);
}
const report = { status: 'running', startedAt: new Date().toISOString(), host: { platform: process.platform, osRelease: os.release(), arch: process.arch },
  scope: 'Standalone owned Win32 sentinel and target in separate processes; relevant Tao style rewrite and SW_SHOW sequence reproduced. No PebbleNote, Tauri, Tao or WebView2 loaded.',
  privacy: 'Only numeric handles/PIDs, own style flags, activation message metadata and timings recorded; no other-app titles or content, clipboard, input injection or user-window mutation.',
  results: [], sessions: [], limitations: ['A successful mechanism probe does not replace actual Tauri/WebView2 integration and input tests', 'A foreground change to any unrelated process makes the affected case inconclusive', 'Only owned helper windows are activated, never an arbitrary user window'] };
let sentinel;
try {
  const compiler = await start('compile');
  await until(() => compiler.exitCode !== undefined, 'compile', 30000); assert.equal(compiler.exitCode, 0, compiler.stderr);
  sentinel = await start('sentinel'); const sentinelReady = await ready(sentinel);
  assert(sentinelReady.visible, 'Owned sentinel must be visible');
  assert.equal(sentinelReady.foregroundHwnd, sentinelReady.hwnd, 'not_exercised: OS did not grant owned sentinel foreground');
  for (const [index, mode] of ['unprotected', 'cbt', 'style', 'windowpos'].entries()) {
    await command(sentinel, `ACTIVATE ${index + 1}`);
    const activated = await until(() => sentinel.rows.find((r) => r.event === 'activated' && r.request === index + 1), 'owned sentinel foreground');
    assert.equal(activated.foregroundHwnd, sentinelReady.hwnd, 'not_exercised: owned sentinel lost foreground before test');
    const target = await start('target', mode); const targetReady = await ready(target);
    assert.equal(targetReady.visible, false, 'Target must start hidden');
    assert.equal(targetReady.pid, target.child.pid);
    await command(sentinel, `ALLOW ${targetReady.pid}`);
    const allowed = await until(() => sentinel.rows.find((r) => r.event === 'allowed' && r.pid === targetReady.pid), 'owned target permission');
    assert(allowed.succeeded && allowed.foregroundHwnd === sentinelReady.hwnd, 'not_exercised: target foreground permission unavailable');
    await command(target, `GO ${sentinelReady.hwnd}`);
    await until(() => target.exitCode !== undefined, `${mode} completion`);
    assert.equal(target.exitCode, 0, target.stderr); assert.equal(target.stderr, '');
    const snapshots = target.rows.filter((r) => r.event === 'snapshot');
    const before = snapshots.find((r) => r.phase === 'before'), after = snapshots.find((r) => r.phase === 'after_guard_removed');
    const explicit = snapshots.find((r) => r.phase === 'after_explicit_focus');
    assert(before && after && explicit);
    const phaseRows = [...sentinel.rows, ...target.rows].filter((r) => r.qpcTicks >= before.qpcTicks && r.qpcTicks <= after.qpcTicks);
    const owned = new Set([0, sentinelReady.pid, targetReady.pid]);
    const external = phaseRows.filter((r) => (r.foregroundPid !== undefined && !owned.has(r.foregroundPid)) || (r.eventPid !== undefined && !owned.has(r.eventPid)));
    const result = { mode, sentinel: { hwnd: sentinelReady.hwnd, pid: sentinelReady.pid }, target: { hwnd: targetReady.hwnd, pid: targetReady.pid },
      snapshots, externalEvents: external, phaseEvents: phaseRows.sort((a, b) => a.qpcTicks - b.qpcTicks),
      visible: after.visible, enabled: after.enabled, styleRestored: (after.exStyle & 0x08000000) === 0,
      preservedSentinel: after.foregroundHwnd === sentinelReady.hwnd, endedNull: after.foregroundHwnd === 0,
      activatedTarget: after.foregroundHwnd === targetReady.hwnd, explicitFocusWorks: explicit.foregroundHwnd === targetReady.hwnd,
      status: external.length ? 'inconclusive_external_foreground' : 'observed', exitCode: target.exitCode };
    assert(result.visible && result.enabled && result.styleRestored && result.explicitFocusWorks, `${mode}: own-window visibility/input restoration or explicit focus failed`);
    report.results.push(result);
    console.log(JSON.stringify({ mode, status: result.status, preservedSentinel: result.preservedSentinel, endedNull: result.endedNull, activatedTarget: result.activatedTarget, explicitFocusWorks: result.explicitFocusWorks }));
  }
  const byMode = new Map(report.results.map((r) => [r.mode, r]));
  report.mechanism = { positiveControlActivates: byMode.get('unprotected')?.activatedTarget,
    cbtLeavesNull: byMode.get('cbt')?.endedNull, styleGuardPreservesSentinel: byMode.get('style')?.preservedSentinel,
    ignoredWindowposFlagActivates: byMode.get('windowpos')?.activatedTarget };
  report.status = report.results.some((r) => r.status !== 'observed') ? 'inconclusive' : 'completed';
} catch (error) {
  report.status = /not_exercised/.test(error.message) ? 'not_exercised' : 'failed'; report.error = { message: error.message, stack: error.stack };
} finally {
  for (const session of sessions) {
    if (session.role !== 'compile' && session.exitCode === undefined) {
      await command(session, 'STOP'); await until(() => session.exitCode !== undefined, 'owned helper normal shutdown').catch((error) => { report.cleanupError = String(error); });
    }
    report.sessions.push({ role: session.role, mode: session.mode, pid: session.child.pid, exitCode: session.exitCode, stderr: session.stderr });
  }
  if (report.cleanupError || sessions.some((s) => s.exitCode !== 0 || s.stderr || (s.role !== 'compile' && !s.rows.findLast((r) => r.event === 'stopped')?.requested))) report.status = 'failed';
  report.finishedAt = new Date().toISOString(); report.files = [];
  for (const name of (await fs.readdir(root)).filter((name) => name.endsWith('.jsonl') || name.endsWith('.control.txt') || name.endsWith('.dll'))) {
    const file = path.join(root, name), bytes = await fs.readFile(file);
    report.files.push({ path: file, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
    if (!name.endsWith('.dll')) await fs.copyFile(file, path.join(evidenceDir, name), 1);
  }
  report.sourceHashes = {};
  for (const name of ['passive-show-probe.cs', 'passive-show-probe.ps1', 'passive-show-probe.mjs']) report.sourceHashes[`tests/native/${name}`] = crypto.createHash('sha256').update(await fs.readFile(path.join(here, name))).digest('hex');
  await fs.writeFile(path.join(evidenceDir, 'probe-results.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
console.log(JSON.stringify({ status: report.status, mechanism: report.mechanism, error: report.error, sessions: report.sessions, evidenceDir }));
process.exitCode = report.status === 'completed' ? 0 : 1;
