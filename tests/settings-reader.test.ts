import { test } from "node:test";
import assert from "node:assert/strict";
import { createSettingsReader } from "../src/lib/settingsReader.ts";

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("concurrent startup readers wait for one subscription and share only the pending IPC", async () => {
  const subscription = deferred<void>();
  const reads: ReturnType<typeof deferred<number>>[] = [];
  let subscriptions = 0;
  const reader = createSettingsReader(() => {
    const result = deferred<number>(); reads.push(result); return result.promise;
  }, () => { subscriptions++; return subscription.promise; });
  const language = reader.get();
  const theme = reader.get();
  const backgrounds = reader.get();
  await tick();
  assert.equal(subscriptions, 1);
  assert.equal(reads.length, 0, "events must be observed before the first snapshot");
  subscription.resolve();
  await tick();
  assert.equal(reads.length, 1);
  reads[0].resolve(10);
  assert.deepEqual(await Promise.all([language, theme, backgrounds]), [10, 10, 10]);

  const reopened = reader.get();
  await tick();
  assert.equal(reads.length, 2, "a completed value must never be cached");
  assert.equal(subscriptions, 1, "the listener belongs to the WebView lifetime");
  reads[1].resolve(20);
  assert.equal(await reopened, 20);
});

test("a rejected shared read reaches every caller and allows a fresh retry", async () => {
  const reads: ReturnType<typeof deferred<number>>[] = [];
  const reader = createSettingsReader(() => {
    const result = deferred<number>(); reads.push(result); return result.promise;
  }, async () => {});
  const first = reader.get();
  const second = reader.get();
  const failures = [assert.rejects(first, /database busy/), assert.rejects(second, /database busy/)];
  await tick();
  assert.equal(reads.length, 1);
  reads[0].reject(new Error("database busy"));
  await Promise.all(failures);
  const retry = reader.get();
  await tick();
  assert.equal(reads.length, 2);
  reads[1].resolve(30);
  assert.equal(await retry, 30);
});

test("settings events separate new readers and an old completion cannot clear their shared request", async () => {
  let changed!: () => void;
  const reads: ReturnType<typeof deferred<number>>[] = [];
  const reader = createSettingsReader(() => {
    const result = deferred<number>(); reads.push(result); return result.promise;
  }, async (notify) => { changed = notify; });
  const old = reader.get();
  await tick();
  changed();
  const latest = reader.get();
  await tick();
  assert.equal(reads.length, 2);
  reads[0].resolve(1);
  assert.equal(await old, 1, "existing consumers retain their own event stale guards");
  const joined = reader.get();
  await tick();
  assert.equal(reads.length, 2, "old cleanup must not discard the latest pending IPC");
  reads[1].resolve(2);
  assert.deepEqual(await Promise.all([latest, joined]), [2, 2]);
});

for (const succeeds of [true, false]) {
  test(`a ${succeeds ? "successful" : "failed"} mutation isolates reads before, during and after it`, async () => {
    const reads: ReturnType<typeof deferred<number>>[] = [];
    const reader = createSettingsReader(() => {
      const result = deferred<number>(); reads.push(result); return result.promise;
    }, async () => {});
    const before = reader.get();
    await tick();
    const write = deferred<string>();
    const changing = reader.change(() => write.promise);
    const outcome = succeeds ? changing : assert.rejects(changing, /write failed/);
    const during = reader.get();
    await tick();
    assert.equal(reads.length, 2);
    if (succeeds) write.resolve("saved"); else write.reject(new Error("write failed"));
    await outcome;
    const after = reader.get();
    await tick();
    assert.equal(reads.length, 3, "mutation completion must discard a read started during the write");
    reads[0].resolve(1); reads[1].resolve(2);
    await Promise.all([before, during]);
    const joined = reader.get();
    await tick();
    assert.equal(reads.length, 3);
    reads[2].resolve(3);
    assert.deepEqual(await Promise.all([after, joined]), [3, 3]);
  });
}

test("subscription failure keeps independent reads available and observation can retry", async () => {
  let subscriptions = 0;
  const reads: ReturnType<typeof deferred<number>>[] = [];
  const reader = createSettingsReader(() => {
    const result = deferred<number>(); reads.push(result); return result.promise;
  }, async () => { if (++subscriptions === 1) throw new Error("events unavailable"); });
  const first = reader.get();
  const second = reader.get();
  await tick();
  assert.equal(subscriptions, 1);
  assert.equal(reads.length, 2, "unobserved snapshots must not be shared");
  reads[0].resolve(1); reads[1].resolve(2);
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  const retry = reader.get();
  const joined = reader.get();
  await tick();
  assert.equal(subscriptions, 2);
  assert.equal(reads.length, 3);
  reads[2].resolve(3);
  assert.deepEqual(await Promise.all([retry, joined]), [3, 3]);
});

test("a synchronously thrown IPC failure also releases the pending slot", async () => {
  let reads = 0;
  const reader = createSettingsReader(() => {
    if (++reads === 1) throw new Error("invoke unavailable");
    return Promise.resolve(4);
  }, async () => {});
  await assert.rejects(reader.get(), /invoke unavailable/);
  assert.equal(await reader.get(), 4);
  assert.equal(reads, 2);
});
