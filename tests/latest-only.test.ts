import assert from "node:assert/strict";
import test from "node:test";
import { LatestOnly, Superseded } from "../src/lib/latestOnly.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

test("an idle gate starts the task at once", async () => {
  const gate = new LatestOnly();
  let started = 0;
  const result = gate.run(async () => { started++; return "first"; });
  assert.equal(started, 1, "no waiting when nothing runs");
  assert.equal(await result, "first");
});

test("while one task runs, only the newest waiting task starts afterwards", async () => {
  const gate = new LatestOnly();
  const first = deferred<string>();
  const started: string[] = [];
  const running = gate.run(() => { started.push("S"); return first.promise; });
  const dropped = gate.run(async () => { started.push("Se"); return "Se"; });
  const newest = gate.run(async () => { started.push("Second"); return "Second"; });
  await assert.rejects(dropped, Superseded);
  assert.deepEqual(started, ["S"], "nothing else starts while the first runs");
  first.resolve("S");
  assert.equal(await running, "S");
  assert.equal(await newest, "Second");
  assert.deepEqual(started, ["S", "Second"]);
});

test("a waiting task starts after maxWaitMs even if the running one never settles", async () => {
  const gate = new LatestOnly(20);
  const stuck = new Promise<string>(() => {});
  void gate.run(() => stuck);
  const started = Date.now();
  assert.equal(await gate.run(async () => "fresh"), "fresh");
  assert.ok(Date.now() - started >= 15, "it waited for the running task first");
});

test("a failing task releases the gate for the next one", async () => {
  const gate = new LatestOnly();
  const failing = gate.run(async () => { throw new Error("db"); });
  const next = gate.run(async () => "ok");
  await assert.rejects(failing, /db/);
  assert.equal(await next, "ok");
  const syncThrow = gate.run(() => { throw new Error("sync"); });
  await assert.rejects(syncThrow, /sync/);
  assert.equal(await gate.run(async () => "after"), "after");
});
