import assert from 'node:assert/strict';

export function checkStructuredEditorDocument(observed, saved) {
  const expected = typeof saved.doc === 'string' ? JSON.parse(saved.doc) : saved.doc;
  assert.deepEqual(observed.doc, expected, 'Recreated editor must preserve the exact saved document structure');
  assert.equal(observed.body, saved.contentText, 'Recreated editor must preserve every persisted text character');
  const count = (node, type) => Number(node.type === type) + (node.content ?? []).reduce((sum, child) => sum + count(child, type), 0);
  return { exactDocument: true, exactPersistedText: true, hardBreaks: count(expected, 'hardBreak'), paragraphs: count(expected, 'paragraph'),
    textCharacters: saved.contentText.length, serialization: 'Tiptap getText blockSeparator newline, repeated-newline collapse and trim matching Note.tsx persistence' };
}

export function checkForeground(records, pid, launchEpochMs, observerExitCode) {
  assert.equal(observerExitCode, 0, 'Observer must exit successfully after unhooking');
  assert.equal(records.filter((r) => r.event === 'ready').length, 1);
  const ready = records.find((r) => r.event === 'ready');
  const stopped = records.findLast((r) => r.event === 'stopped');
  assert(ready.epochMs <= launchEpochMs, 'Foreground hook must precede app launch');
  assert(stopped?.requested === true && stopped.epochMs > launchEpochMs, 'Complete requested observation required');
  assert(ready.hwnd && ready.pid, 'inconclusive: An initial foreground window must be observable');
  // PID may be assigned after an early event. The observer's historical owned
  // boolean is descriptive; always reclassify every numeric PID here.
  const foreground = records.filter((r) => r.event === 'foreground');
  assert(!foreground.some((r) => r.pid === pid || r.currentPid === pid), 'Passive startup activated an owned native window');
  assert.notEqual(stopped.pid, pid, 'Owned app must not end in the foreground');
  const externalChanges = foreground.filter((r) => r.hwnd !== ready.hwnd || r.pid !== ready.pid);
  assert.equal(externalChanges.length, 0, 'inconclusive: External foreground changes');
  assert.equal(stopped.hwnd, ready.hwnd, 'inconclusive: Foreground changed without a matching hook event');
  assert.equal(stopped.pid, ready.pid);
  return { passed: true, initialHwnd: ready.hwnd, initialPid: ready.pid, ownedPid: pid, events: foreground.length };
}

export function checkWindowOrder(expected, status, snapshot) {
  const windows = status.windows.filter((w) => /^note-\d+$/.test(w.label));
  assert.equal(windows.length, expected.length);
  assert.equal(snapshot.ownedPid, status.pid);
  const handles = windows.map((w) => Number(w.hwnd));
  assert.equal(new Set(handles).size, expected.length);
  assert.deepEqual(snapshot.windows.map((w) => w.hwnd).sort((a, b) => a - b), [...handles].sort((a, b) => a - b));
  const byHandle = new Map(windows.map((w) => [Number(w.hwnd), expected.find((n) => `note-${n.id}` === w.label)]));
  const actual = [];
  for (const item of snapshot.windows) {
    const note = byHandle.get(item.hwnd);
    assert(note);
    assert(item.owned && item.pid === status.pid && item.visible && item.validBefore && item.validAfter && item.bounded);
    assert.equal(item.styleError, 0);
    assert.equal(item.topmost, Boolean(note.always_on_top), `note-${note.id} topmost band changed`);
    const above = item.ownedAbove.map((h) => byHandle.get(h)).filter((n) => n && Boolean(n.always_on_top) === item.topmost).map((n) => n.id);
    // GW_HWNDPREV starts at the nearest higher window, so expected z is ascending.
    const expectedAbove = expected.filter((n) => Boolean(n.always_on_top) === item.topmost && n.z > note.z).sort((a, b) => a.z - b.z).map((n) => n.id);
    assert.deepEqual(above, expectedAbove, `note-${note.id} saved z order not preserved`);
    const native = windows.find((w) => Number(w.hwnd) === item.hwnd);
    assert(native.visible && native.scaleFactor > 0);
    assert(Math.abs(native.innerSize.width / native.scaleFactor - note.w) <= 1 / native.scaleFactor + 0.001);
    assert(Math.abs(native.innerSize.height / native.scaleFactor - note.h) <= 1 / native.scaleFactor + 0.001);
    actual.push({ id: note.id, hwnd: item.hwnd, topmost: item.topmost, above });
  }
  return actual.sort((a, b) => a.id - b.id);
}

export function checkRestoreConcurrency(trace, expected, { complete = false } = {}) {
  const labels = new Set(expected.map((note) => `note-${note.id}`));
  const policies = trace.filter((event) => event.event === 'restore_policy');
  assert.equal(policies.length, 1, 'Exactly one startup restore policy required');
  assert.equal(policies[0].details.concurrency, 2, 'Production default must select two pending surfaces');
  assert(!trace.some((event) => ['restore_candidate_timeout', 'restore_candidate_fallback'].includes(event.event)), 'Timeout/fallback invalidates the bounded policy');
  const pending = new Map(), loading = new Set(), begun = new Set(), created = new Map(), ready = new Map();
  let maxPending = 0, maxLoading = 0, cancelled = false;
  for (const event of trace) {
    const details = event.details, label = details?.label;
    if (event.event === 'restore_cancelled') cancelled = true;
    if (event.event === 'restore_complete') {
      assert.equal(pending.size, 0, 'Completion was announced before pending surfaces drained');
      assert.equal(loading.size, 0, 'Completion was announced before readiness drained');
    }
    if (!['restore_create_begin', 'restore_create_end', 'restore_slot_released', 'note_surface_ready'].includes(event.event)) continue;
    assert(labels.has(label), `Unexpected restored surface: ${label}`);
    if (event.event === 'restore_create_begin') {
      assert(!cancelled, 'No create begins after cancellation');
      assert(!begun.has(label), `${label}: duplicate create`); begun.add(label);
      assert.equal(details.bounded, true);
      assert.equal(details.inFlight, pending.size, `${label}: pending trace must match reconstructed queue`);
      pending.set(label, null); loading.add(label);
      maxPending = Math.max(maxPending, pending.size); maxLoading = Math.max(maxLoading, loading.size);
      assert(maxPending <= 2 && maxLoading <= 2, 'Creation/readiness concurrency exceeded two');
    } else if (event.event === 'restore_create_end') {
      assert(pending.has(label) && !created.has(label), `${label}: unmatched create completion`);
      assert.equal(details.succeeded, true, `${label}: creation failed`);
      assert(Number.isSafeInteger(details.generation) && details.generation > 0);
      created.set(label, details.generation); pending.set(label, details.generation);
      if (ready.has(label)) assert.equal(ready.get(label), details.generation);
    } else if (event.event === 'note_surface_ready') {
      assert(begun.has(label) && !ready.has(label), `${label}: unmatched or repeated readiness`);
      assert(Number.isSafeInteger(details.generation) && details.generation > 0);
      ready.set(label, details.generation); loading.delete(label);
      if (created.has(label)) assert.equal(created.get(label), details.generation);
    } else {
      assert.equal(details.reason, 'ready', `${label}: fixture surface disappeared before readiness`);
      assert(pending.has(label) && ready.has(label), `${label}: released before readiness`);
      assert.equal(pending.get(label), details.generation, `${label}: released another generation`);
      assert.equal(ready.get(label), details.generation);
      pending.delete(label);
    }
  }
  if (complete) {
    const completions = trace.filter((event) => event.event === 'restore_complete');
    assert.equal(completions.length, 1);
    assert.equal(completions[0].details.concurrencyRequested, 2);
    assert.equal(completions[0].details.validCandidate, true, 'Restore must complete without fallback');
    assert.equal(completions[0].details.inFlight, 0, 'Completion must report a drained queue');
    assert(!cancelled, 'Complete restoration cannot be cancelled');
    assert.equal(created.size, labels.size); assert.equal(ready.size, labels.size);
    assert.equal(pending.size, 0); assert.equal(loading.size, 0);
  }
  return { passed: true, concurrency: 2, maxPending, maxLoading, pendingAtEnd: pending.size, loadingAtEnd: loading.size, cancelled };
}

export function checkCompleteTrace(trace, expected) {
  const concurrency = checkRestoreConcurrency(trace, expected, { complete: true });
  for (const note of expected) {
    const label = `note-${note.id}`;
    const ready = trace.filter((e) => e.event === 'note_surface_ready' && e.details.label === label);
    const visible = trace.filter((e) => e.event === 'note_surface_visible' && e.details.label === label);
    assert.equal(ready.length, 1, `${label} ready count`);
    assert.equal(visible.length, 1, `${label} visible count`);
    assert.equal(ready[0].details.generation, visible[0].details.generation);
  }
  return { passed: true, notes: expected.length, concurrency, visibleBoundary: 'Native post-show/focus/refresh trace; not physical pixel paint' };
}

export function checkBodyGenerations(bodies, trace) {
  for (const body of bodies) {
    const ready = trace.find((e) => e.event === 'note_surface_ready' && e.details.label === body.label);
    assert(ready && body.generation !== null && body.generation !== undefined);
    // Initialization injects a string; serde records its u64 value as JSON number.
    assert.equal(String(body.generation), String(ready.details.generation), `${body.label} DOM/native generation`);
  }
}

export function checkMemoryPolicy(labels, observations, activeLabel = null, { visiblePassive = false } = {}) {
  assert.equal(new Set(labels).size, labels.length);
  assert.deepEqual(observations.map((item) => item.label).sort(), [...labels].sort(), 'Complete memory policy observation required');
  assert(activeLabel === null || labels.includes(activeLabel), 'Active native window must be in the expected set');
  for (const item of observations) {
    const target = item.lastMemoryTarget;
    assert(target?.event === 'webview_memory_target' && target.details.label === item.label, `${item.label}: matching latest memory target required`);
    assert.equal(target.details.succeeded, true, `${item.label}: latest memory request must succeed`);
    assert.equal(target.details.errorCode, null, `${item.label}: memory interface error`);
    assert.equal(target.details.activityError ?? null, null, `${item.label}: native activity fallback is not a policy pass`);
    assert.equal(target.details.level, item.label === activeLabel ? 'normal' : 'low', `${item.label}: incorrect latest memory policy`);
    if (visiblePassive) {
      assert.equal(activeLabel, null);
      assert.equal(target.details.request, 'refresh', `${item.label}: visible passive policy must come from native activity refresh`);
      assert.equal(target.details.nativeVisible, true);
      assert.equal(target.details.nativeForeground, false);
      assert.equal(target.details.activityError, null, `${item.label}: successful native activity observation required`);
    }
    if (target.details.request === 'refresh') {
      assert.equal(target.details.nativeForeground, item.label === activeLabel, `${item.label}: refresh must agree with actual native foreground`);
      if (item.label === activeLabel) assert.equal(target.details.nativeVisible, true);
    }
  }
  return { passed: true, notes: labels.length, activeLabel };
}

export function checkNativeMemoryTransition(observations, label, foreground, activation) {
  const event = observations.find((item) => item.label === label)?.lastMemoryTarget;
  assert(event, `${label}: native activation must produce a memory observation`);
  assert.equal(event.details.request, 'refresh', 'Native-only activation must be handled by activity refresh');
  assert.equal(event.details.nativeForeground, foreground);
  assert.equal(event.details.nativeVisible, true, 'Native-only activation keeps the note visible');
  assert.equal(event.qpcFrequency, activation.begin.qpcFrequency);
  assert(event.qpcTicks >= activation.begin.qpcTicks, 'Native activity refresh must follow the activation request');
  return { passed: true, label, foreground, event, activation };
}

export function checkRecreatedSurface(previous, closedSnapshot, current) {
  assert.equal(current.label, previous.label);
  assert(previous.generation !== undefined && current.generation !== undefined);
  assert.notEqual(String(current.generation), String(previous.generation), 'Reopened label must have a new surface generation');
  assert.equal(closedSnapshot.windows.length, 1);
  const closed = closedSnapshot.windows[0];
  assert.equal(closed.hwnd, previous.hwnd);
  assert(!closed.validBefore && !closed.validAfter, 'Old owned HWND must be gone before recreation');
  assert(Number.isSafeInteger(current.hwnd) && current.hwnd > 0);
  return { passed: true, label: current.label, previousGeneration: previous.generation, currentGeneration: current.generation,
    previousHwnd: previous.hwnd, currentHwnd: current.hwnd, hwndReused: current.hwnd === previous.hwnd };
}
