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
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'passive-show-activation-probe-v3.ps1'), '-Root', root, '-Role', role, '-Mode', mode], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const session = { child, role, mode, prefix, rows: [], stderr: '', buffer: '', exitCode: undefined };
  child.stdout.on('data', (data) => {
    session.buffer += data.toString('utf8'); let end;
    while ((end = session.buffer.indexOf('\n')) >= 0) {
      const line = session.buffer.slice(0, end).trim(); session.buffer = session.buffer.slice(end + 1);
      if (line) { try { session.rows.push(JSON.parse(line)); } catch { session.stderr += line; } }
    }
  });
  child.stderr.on('data', (data) => { session.stderr += data.toString('utf8'); });
  child.on('close', (code) => { session.exitCode = code; });
  child.on('error', (error) => { session.stderr += String(error); session.exitCode = -1; });
  sessions.push(session); return session;
}
async function command(session, line) { await fs.appendFile(path.join(root, `${session.prefix}.control.txt`), line + '\n'); }
async function row(session, predicate, description) {
  return until(() => {
    if (session.exitCode !== undefined) throw new Error(`${session.role} ${session.mode} ended before ${description}: ${session.stderr}`);
    return session.rows.find(predicate);
  }, description);
}
let request = 0;
async function checkpoint(session) {
  const id = ++request; await command(session, `CHECKPOINT ${id}`);
  return row(session, (r) => r.event === 'checkpoint' && r.request === id, 'checkpoint');
}
async function selfActivate(sentinel) {
  const id = ++request; await command(sentinel, `ACTIVATE ${id}`);
  const result = await row(sentinel, (r) => r.event === 'activated' && r.request === id, 'sentinel activation');
  assert(result.succeeded && result.foregroundPid === sentinel.child.pid);
  return { begin: sentinel.rows.find((r) => r.event === 'self_activation_begin' && r.request === id), result };
}
async function grantReturn(target, sentinel) {
  const id = ++request; await command(target, `ALLOW_BACK ${sentinel.child.pid} ${id}`);
  const grant = await row(target, (r) => r.event === 'return_allowed' && r.request === id, 'owned return grant');
  assert(grant.succeeded && grant.foregroundPid === target.child.pid); return grant;
}
async function stop(session) {
  if (session.exitCode === undefined) { await command(session, 'STOP'); await until(() => session.exitCode !== undefined, 'owned helper normal shutdown'); }
  assert.equal(session.exitCode, 0, session.stderr); assert.equal(session.stderr, '');
  assert(session.rows.findLast((r) => r.event === 'stopped')?.requested);
}
const report = { status: 'running', startedAt: new Date().toISOString(), host: { platform: process.platform, osRelease: os.release(), arch: process.arch },
  scope: 'Standalone owned Win32 sentinel and target in separate processes. Reproduces relevant Tao style rewrite/SW_SHOW and observes native SetForegroundWindow roundtrips after guard removal. No PebbleNote/Tauri/Tao/WebView2 loaded.',
  privacy: 'Only numeric HWND/PID, own style flags, activation message metadata and timings. No user window mutation or content, clipboard, input injection.',
  results: [], sessions: [], limitations: ['Mechanism experiment does not replace actual Tauri/WebView2 integration.', 'Unrelated actual foreground during a phase makes it inconclusive.', 'PostMessage is a queued observation, not an atomic transition snapshot.'] };
try {
  const compiler = await start('compile');
  await until(() => compiler.exitCode !== undefined, 'compile', 30000); assert.equal(compiler.exitCode, 0, compiler.stderr);
  const sentinel = await start('sentinel');
  const sr = await row(sentinel, (r) => r.event === 'ready', 'sentinel ready');
  assert.equal(sr.pid, sentinel.child.pid); assert(sr.visible && sr.foregroundHwnd === sr.hwnd, 'not_exercised: sentinel not foreground');
  assert(sentinel.rows.some((r) => r.event === 'subclass_activation' && r.message === 7));
  for (const mode of ['style', 'unprotected']) {
    await selfActivate(sentinel);
    const target = await start('target', mode);
    const tr = await row(target, (r) => r.event === 'ready', 'target ready');
    assert.equal(tr.pid, target.child.pid); assert.equal(tr.visible, false);
    await command(sentinel, `ALLOW ${tr.pid}`);
    const grant = await row(sentinel, (r) => r.event === 'allowed' && r.pid === tr.pid, 'grant');
    assert(grant.succeeded && grant.foregroundHwnd === sr.hwnd);
    await command(target, `GO ${sr.hwnd}`);
    const show = await row(target, (r) => r.event === 'passive_show_complete', 'passive show');
    const after = target.rows.find((r) => r.event === 'snapshot' && r.phase === 'after_guard_removed');
    assert(after.visible && after.enabled && (after.exStyle & 0x08000000) === 0);
    if (mode === 'style') assert.equal(show.foregroundHwnd, sr.hwnd, 'Style guard must preserve actual foreground');
    else assert.equal(show.foregroundHwnd, tr.hwnd, 'Unprotected positive control must acquire foreground');
    const result = { mode, sentinel: sr, target: tr, grant, show, snapshots: target.rows.filter((r) => r.event === 'snapshot'), roundtrips: [] };
    report.results.push(result);
    if (mode !== 'style') { result.initialReturnGrant = await grantReturn(target, sentinel); await selfActivate(sentinel); }
    for (let cycle = 1; cycle <= 3; cycle++) {
      const id = ++request;
      await command(sentinel, `ACTIVATE_OWNED ${id} ${tr.pid} ${tr.hwnd}`);
      const activationResult = await row(sentinel, (r) => r.event === 'native_activated' && r.request === id, 'native activation');
      const activationBegin = sentinel.rows.find((r) => r.event === 'native_activation_begin' && r.request === id);
      assert(activationResult.succeeded && activationResult.ownedAfter && activationResult.foregroundHwnd === tr.hwnd);
      const active = await checkpoint(target);
      assert.equal(active.foregroundHwnd, tr.hwnd);
      const returnGrant = await grantReturn(target, sentinel);
      const back = await selfActivate(sentinel);
      const inactive = await checkpoint(target), finalSentinel = await checkpoint(sentinel);
      assert.equal(inactive.foregroundHwnd, sr.hwnd); assert.equal(finalSentinel.focusHwnd, sr.hwnd);
      const interval = (rows, begin, end) => rows.filter((r) => r.qpcTicks >= begin.qpcTicks && r.qpcTicks <= end.qpcTicks);
      const summarize = (begin, end) => {
        const targetEvents = interval(target.rows, begin, end), sentinelEvents = interval(sentinel.rows, begin, end);
        const external = [...targetEvents, ...sentinelEvents].filter((r) => r.foregroundPid !== undefined && ![sr.pid, tr.pid, 0].includes(r.foregroundPid));
        return { targetEvents, sentinelEvents, targetMessages: targetEvents.filter((r) => r.event === 'subclass_activation').map((r) => r.message),
          targetPostQueries: targetEvents.filter((r) => r.event === 'post_activation_query'),
          targetWinEvents: targetEvents.filter((r) => r.event === 'foreground_event'),
          sentinelWinEvents: sentinelEvents.filter((r) => r.event === 'foreground_event'), external };
      };
      const into = summarize(activationBegin, active), out = summarize(back.begin, inactive);
      result.roundtrips.push({ cycle, activationBegin, activationResult, active, returnGrant, back, inactive, finalSentinel, into, out });
      console.log(JSON.stringify({ mode, cycle, into: { messages: into.targetMessages, post: into.targetPostQueries.length, winEvent: into.targetWinEvents.length }, out: { messages: out.targetMessages, post: out.targetPostQueries.length, winEvent: out.targetWinEvents.length } }));
    }
    await stop(target);
  }
  await stop(sentinel);
  report.status = report.results.some((r) => r.roundtrips.some((t) => t.into.external.length || t.out.external.length)) ? 'inconclusive_external_foreground' : 'completed';
} catch (error) {
  report.status = /not_exercised/.test(error.message) ? 'not_exercised' : 'failed'; report.error = { message: error.message, stack: error.stack };
} finally {
  for (const session of sessions) {
    if (session.role !== 'compile') { try { await stop(session); } catch (error) { (report.cleanupErrors ??= []).push(String(error)); report.status = 'failed'; } }
    report.sessions.push({ role: session.role, mode: session.mode, pid: session.child.pid, exitCode: session.exitCode, stderr: session.stderr });
  }
  report.finishedAt = new Date().toISOString(); report.files = [];
  for (const name of (await fs.readdir(root)).filter((name) => /\.(jsonl|txt|dll)$/.test(name))) {
    const file = path.join(root, name), bytes = await fs.readFile(file);
    report.files.push({ path: file, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
    if (!name.endsWith('.dll')) await fs.copyFile(file, path.join(evidenceDir, name), 1);
  }
  report.sourceHashes = {};
  for (const extension of ['cs', 'ps1', 'mjs']) {
    const name = `passive-show-activation-probe-v3.${extension}`, bytes = await fs.readFile(path.join(here, name));
    report.sourceHashes[`tests/native/${name}`] = crypto.createHash('sha256').update(bytes).digest('hex');
    await fs.writeFile(path.join(evidenceDir, name), bytes, { flag: 'wx' });
  }
  await fs.writeFile(path.join(evidenceDir, 'probe-results.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
console.log(JSON.stringify({ status: report.status, error: report.error, sessions: report.sessions, evidenceDir }));
process.exitCode = report.status === 'completed' ? 0 : 1;
