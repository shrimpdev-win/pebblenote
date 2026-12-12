// Visible, explicitly owned Win32 sentinel. It never activates a user window.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function bindOwnedSentinelEnvironment(env, ready = null) {
  const keys = ['PEBBLENOTE_VALIDATION_SENTINEL_PID', 'PEBBLENOTE_VALIDATION_SENTINEL_HWND'];
  if (ready) {
    assert(Number.isSafeInteger(ready.pid) && ready.pid > 0 && ready.pid < 0xffffffff);
    assert(Number.isSafeInteger(ready.hwnd) && ready.hwnd > 0);
    assert(ready.visible && ready.foregroundHwnd === ready.hwnd && ready.foregroundPid === ready.pid);
  }
  const removedKeys = Object.keys(env).filter((key) => keys.includes(key.toUpperCase()));
  for (const key of removedKeys) delete env[key];
  if (ready) { env[keys[0]] = String(ready.pid); env[keys[1]] = String(ready.hwnd); }
  return { configured: !!ready, removedKeys, values: ready ? { [keys[0]]: env[keys[0]], [keys[1]]: env[keys[1]] } : {} };
}
async function until(fn, description, limit = 20000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) { const value = fn(); if (value) return value; await sleep(20); }
  throw new Error(`${description} timed out`);
}
export async function startOwnedSentinel(profile) {
  const root = path.join(profile, 'owned-focus-sentinel');
  await fs.mkdir(root); await fs.writeFile(path.join(root, '.pebblenote-validation'), 'PebbleNote native validation\n', { flag: 'wx' });
  async function launch(role) {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'passive-show-probe.ps1'), '-Root', root, '-Role', role], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const state = { child, rows: [], stderr: '', exitCode: undefined, buffer: '' };
    child.stdout.on('data', (bytes) => {
      state.buffer += bytes.toString('utf8'); let end;
      while ((end = state.buffer.indexOf('\n')) >= 0) {
        const line = state.buffer.slice(0, end).trim(); state.buffer = state.buffer.slice(end + 1);
        if (line) { try { state.rows.push(JSON.parse(line)); } catch { state.stderr += line; } }
      }
    });
    child.stderr.on('data', (bytes) => { state.stderr += bytes.toString('utf8'); });
    child.on('close', (code) => { state.exitCode = code; });
    child.on('error', (error) => { state.stderr += String(error); state.exitCode = -1; });
    return state;
  }
  const compiler = await launch('compile');
  await until(() => compiler.exitCode !== undefined, 'owned sentinel compile', 30000);
  assert.equal(compiler.exitCode, 0, compiler.stderr);
  const control = path.join(root, 'sentinel.control.txt'); await fs.writeFile(control, '', { flag: 'wx' });
  const state = await launch('sentinel');
  const stop = async () => {
    if (state.exitCode === undefined) {
      await fs.appendFile(control, 'STOP\n'); await until(() => state.exitCode !== undefined, 'owned sentinel stop');
    }
    assert.equal(state.exitCode, 0, state.stderr); assert.equal(state.stderr, '');
    assert(state.rows.findLast((r) => r.event === 'stopped')?.requested, 'Sentinel must stop on request, not its deadline');
    return { pid: state.child.pid, exitCode: state.exitCode, rows: state.rows, output: path.join(root, 'sentinel.jsonl') };
  };
  try {
    const ready = await until(() => {
      if (state.exitCode !== undefined) throw new Error(`Sentinel exited: ${state.stderr}`);
      return state.rows.find((r) => r.event === 'ready');
    }, 'owned sentinel ready');
    assert.equal(ready.pid, state.child.pid);
    assert(ready.visible && ready.foregroundHwnd === ready.hwnd, 'not_exercised: owned sentinel not foreground');
    assert(state.rows.some((r) => r.event === 'window_activation_message' && r.message === 7 && r.hwnd === ready.hwnd), 'Sentinel must receive actual WM_SETFOCUS before observation');
    let checkpointSequence = 0, grantedPid = null;
    return { state, ready, stop,
      async allow(pid) {
        assert(Number.isSafeInteger(pid) && pid > 0);
        await fs.appendFile(control, `ALLOW ${pid}\n`);
        const allowed = await until(() => state.rows.find((r) => r.event === 'allowed' && r.pid === pid), 'owned app foreground permission');
        assert(allowed.succeeded && allowed.foregroundHwnd === ready.hwnd);
        grantedPid = pid;
        return allowed;
      },
      async activateOwned(pid, hwnd) {
        assert.equal(pid, grantedPid);
        assert(Number.isSafeInteger(hwnd) && hwnd > 0);
        const request = ++checkpointSequence;
        await fs.appendFile(control, `ACTIVATE_OWNED ${request} ${pid} ${hwnd}\n`);
        const result = await until(() => state.rows.find((row) => row.event === 'native_activated' && row.request === request), 'owned native activation');
        const begin = state.rows.find((row) => row.event === 'native_activation_begin' && row.request === request);
        assert(begin && result.succeeded && result.ownedAfter);
        assert.equal(result.targetHwnd, hwnd); assert.equal(result.targetPid, pid);
        assert.equal(result.foregroundHwnd, hwnd); assert.equal(result.foregroundPid, pid);
        return { begin, result };
      },
      async selfActivate() {
        const request = ++checkpointSequence;
        await fs.appendFile(control, `ACTIVATE ${request}\n`);
        const result = await until(() => state.rows.find((row) => row.event === 'activated' && row.request === request), 'owned sentinel reactivation');
        const begin = state.rows.find((row) => row.event === 'self_activation_begin' && row.request === request);
        assert(begin, 'Sentinel activation result must have a matching begin record');
        assert(result.succeeded, 'not_exercised: OS denied owned sentinel foreground return');
        assert.equal(result.foregroundHwnd, ready.hwnd, 'inconclusive: owned sentinel did not retain actual foreground');
        assert.equal(result.foregroundPid, ready.pid, 'inconclusive: another process became foreground during sentinel return');
        return { begin, result };
      },
      async checkpoint() {
        const request = ++checkpointSequence;
        await fs.appendFile(control, `CHECKPOINT ${request}\n`);
        const checkpoint = await until(() => state.rows.find((r) => r.event === 'checkpoint' && r.request === request), 'sentinel passive message barrier');
        assert.equal(checkpoint.foregroundHwnd, ready.hwnd);
        assert.equal(checkpoint.focusHwnd, ready.hwnd, 'Sentinel keyboard focus must remain on its owned window');
        return checkpoint;
      },
    };
  } catch (error) {
    try { await stop(); }
    catch (cleanup) { error.message += `; sentinel cleanup failed for owned PID ${state.child.pid}: ${cleanup.message}`; }
    throw error;
  }
}

export function checkControlledForeground(records, sentinel, pid, launchEpochMs, endRecord) {
  const ready = records.find((r) => r.event === 'ready');
  assert(ready && ready.epochMs <= launchEpochMs && endRecord.epochMs > launchEpochMs);
  assert.equal(ready.hwnd, sentinel.ready.hwnd); assert.equal(endRecord.foregroundHwnd, sentinel.ready.hwnd);
  assert.equal(endRecord.foregroundPid, sentinel.ready.pid);
  const during = records.filter((r) => r.epochMs >= launchEpochMs && r.epochMs <= endRecord.epochMs);
  for (const event of during.filter((r) => r.event === 'foreground')) {
    // A nonactivating SW_SHOW can emit a target notification despite a stable
    // foreground. Classify the notification separately and check current native
    // state plus the independent sentinel's focus-loss messages.
    assert.equal(event.currentHwnd, sentinel.ready.hwnd, 'Actual foreground changed during passive presentation');
    assert.equal(event.currentPid, sentinel.ready.pid);
  }
  for (const sample of during.filter((r) => r.event === 'snapshot')) assert.equal(sample.foregroundHwnd, sentinel.ready.hwnd);
  const sentinelDuring = sentinel.state.rows.filter((r) => r.epochMs >= launchEpochMs && r.epochMs <= endRecord.epochMs);
  assert(!sentinelDuring.some((r) => r.event === 'window_activation_message' && (r.message === 8 || ((r.message === 6 || r.message === 28) && (r.wparam & 0xffff) === 0))), 'Sentinel lost focus/activation during passive presentation');
  const changed = sentinelDuring.filter((r) => (r.foregroundPid !== undefined && r.foregroundPid !== sentinel.ready.pid)
    || (r.foregroundHwnd !== undefined && r.foregroundHwnd !== sentinel.ready.hwnd));
  assert.equal(changed.length, 0, 'Sentinel independently observed actual foreground change, NULL or external interference');
  return { passed: true, ownedPid: pid, sentinel: sentinel.ready, endRecord,
    notificationOnlyCount: during.filter((r) => r.event === 'foreground' && r.pid === pid && r.currentPid === sentinel.ready.pid).length,
    sentinelDuring, scope: 'Native foreground snapshots/callbacks and sentinel focus-loss messages; generated CDP input is checked separately' };
}
