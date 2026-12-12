import test from 'node:test';
import assert from 'node:assert/strict';
import { checkControlledForeground, bindOwnedSentinelEnvironment } from './owned-focus-sentinel.mjs';
const fixture = () => ({
  records: [{ event: 'ready', epochMs: 10, hwnd: 101, pid: 1 },
    { event: 'foreground', epochMs: 25, hwnd: 202, pid: 2, currentHwnd: 101, currentPid: 1 }],
  sentinel: { ready: { hwnd: 101, pid: 1 }, state: { rows: [{ event: 'window_activation_message', epochMs: 9, message: 7, hwnd: 101, foregroundHwnd: 101, foregroundPid: 1 }] } },
  end: { event: 'checkpoint', epochMs: 40, foregroundHwnd: 101, foregroundPid: 1, focusHwnd: 101 },
});
test('notification-only target event is distinguished from native foreground/focus loss', () => {
  const f = fixture();
  const result = checkControlledForeground(f.records, f.sentinel, 2, 20, f.end);
  assert.equal(result.passed, true); assert.equal(result.notificationOnlyCount, 1);
});
test('actual temporary NULL/target foreground cannot pass even when restored by the end', () => {
  for (const [hwnd, pid] of [[0, 0], [202, 2]]) {
    const f = fixture(); f.records[1].currentHwnd = hwnd; f.records[1].currentPid = pid;
    assert.throws(() => checkControlledForeground(f.records, f.sentinel, 2, 20, f.end), /Actual foreground/);
  }
});
test('sentinel focus loss or deactivation cannot be hidden by a final restored snapshot', () => {
  for (const message of [6, 8, 28]) {
    const f = fixture(); f.sentinel.state.rows.push({ event: 'window_activation_message', epochMs: 30, message, wparam: 0, foregroundPid: 1 });
    assert.throws(() => checkControlledForeground(f.records, f.sentinel, 2, 20, f.end), /lost focus/);
  }
});
test('sentinel catches an actual app foreground that the other observer missed', () => {
  const f = fixture();
  f.sentinel.state.rows.push({ event: 'foreground_event', epochMs: 30, eventHwnd: 202, eventPid: 2, foregroundHwnd: 202, foregroundPid: 2 });
  assert.throws(() => checkControlledForeground(f.records, f.sentinel, 2, 20, f.end), /independently observed/);
});

test('only a live ready owned sentinel replaces case-variant inherited grant identities', () => {
  const env = { pebblenote_validation_sentinel_pid: '999', PebbleNote_Validation_Sentinel_Hwnd: '888',
    PEBBLENOTE_VALIDATION_RESTORE_CONCURRENCY: 'legacy', KEEP: 'unchanged' };
  const ready = { pid: 12, hwnd: 34, visible: true, foregroundHwnd: 34, foregroundPid: 12 };
  const result = bindOwnedSentinelEnvironment(env, ready);
  assert.equal(result.removedKeys.length, 2);
  assert.deepEqual(env, { PEBBLENOTE_VALIDATION_SENTINEL_PID: '12', PEBBLENOTE_VALIDATION_SENTINEL_HWND: '34',
    PEBBLENOTE_VALIDATION_RESTORE_CONCURRENCY: 'legacy', KEEP: 'unchanged' });
  bindOwnedSentinelEnvironment(env);
  assert.deepEqual(env, { PEBBLENOTE_VALIDATION_RESTORE_CONCURRENCY: 'legacy', KEEP: 'unchanged' });
});

test('sentinel grant environment rejects wildcard PID or unconfirmed initial foreground', () => {
  const ready = { pid: 12, hwnd: 34, visible: true, foregroundHwnd: 34, foregroundPid: 12 };
  for (const change of [{ pid: 0xffffffff }, { pid: 0 }, { hwnd: 0 }, { foregroundHwnd: 99 }, { foregroundPid: 99 }, { visible: false }]) {
    const env = { KEEP: 'unchanged' };
    assert.throws(() => bindOwnedSentinelEnvironment(env, { ...ready, ...change }));
    assert.deepEqual(env, { KEEP: 'unchanged' });
  }
});
