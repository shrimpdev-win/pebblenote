import { test } from "node:test";
import assert from "node:assert/strict";
import { PagedList, type ListPage } from "../src/lib/pagedList.ts";
import { api } from "../src/lib/api.ts";

type Item = { id: number };
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const page = (ids: number[], nextOffset: number | null = null): ListPage<Item> => ({ items: ids.map((id) => ({ id })), nextOffset });

test("older search responses cannot overwrite the newest scope", async () => {
  const old = deferred<ListPage<Item>>();
  const latest = deferred<ListPage<Item>>();
  const list = new PagedList<Item>(() => old.promise, () => {});
  const oldRequest = list.refresh();
  const newRequest = list.reset(() => latest.promise);
  latest.resolve(page([20]));
  await newRequest;
  old.resolve(page([10]));
  await oldRequest;
  assert.deepEqual(list.state.items, [{ id: 20 }]);
  assert.equal(list.state.loading, false);
});

test("old pages and their errors cannot append to or poison a different filter", async () => {
  for (const reject of [false, true]) {
    const old = deferred<ListPage<Item>>();
    const list = new PagedList<Item>((offset) => offset ? old.promise : Promise.resolve(page([1], 1)), () => {}, 1);
    await list.refresh();
    const more = list.loadMore();
    await list.reset(async () => page([50]));
    if (reject) old.reject(new Error("obsolete")); else old.resolve(page([2]));
    await more;
    assert.deepEqual(list.state.items, [{ id: 50 }]);
    assert.equal(list.state.error, null);
    assert.equal(list.state.loading, false);
  }
});

test("a failed page retains continuation, unlocks, and retries without duplicates", async () => {
  let fail = true;
  const list = new PagedList<Item>(async (offset) => {
    if (!offset) return page([1, 2], 2);
    if (fail) throw new Error("temporarily locked");
    return page([2, 3]);
  }, () => {}, 2);
  await list.refresh();
  await list.loadMore();
  assert.match(list.state.error!, /temporarily locked/);
  assert.equal(list.state.loading, false);
  assert.equal(list.state.nextOffset, 2);
  fail = false;
  await list.loadMore();
  assert.deepEqual(list.state.items.map((item) => item.id), [1, 2, 3]);
  assert.equal(list.state.error, null);
});

test("failed initial queries can retry and invalid continuations stop safely", async () => {
  const list = new PagedList<Item>(async () => { throw new Error("offline"); }, () => {});
  await list.refresh();
  assert.equal(list.state.loading, false);
  await list.reset(async () => page([1]));
  assert.equal(list.state.error, null);
  await list.reset(async () => page([2], 0));
  assert.match(list.state.error!, /continuation/);
  assert.equal(list.state.loading, false);
});

test("clip adapter and reload preserve 1,050 and 5,000 rows across the server cap", async () => {
  let records = Array.from({ length: 5100 }, (_, id) => ({ id }));
  const calls: number[] = [];
  const previousWindow = (globalThis as any).window;
  (globalThis as any).window = { __TAURI_INTERNALS__: { invoke: async (_cmd: string, args: any) => {
    const { offset, limit } = args.query;
    calls.push(limit);
    return records.slice(offset, offset + Math.min(limit, 1000));
  } } };
  try {
    for (const depth of [1050, 5000]) {
      const list = new PagedList((offset, limit) => api.clipsPage("", "all", offset, limit), () => {});
      await list.refresh(depth);
      assert.equal(list.state.items.length, depth);
      assert.equal(list.state.nextOffset, depth);
      const selectedId = list.state.items[depth - 1].id;
      records = [{ id: -depth }, ...records];
      await list.refresh(depth, selectedId);
      assert.ok(list.state.items.length >= depth);
      assert.ok(list.state.items.some((item) => item.id === selectedId));
      assert.equal(new Set(list.state.items.map((item) => item.id)).size, list.state.items.length);
      await list.loadMore();
      assert.ok(list.state.items.some((item) => item.id === selectedId));
      while (list.state.nextOffset !== null) await list.loadMore();
      assert.deepEqual(list.state.items.map((item) => item.id), records.map((item) => item.id));
    }
    assert.ok(calls.every((limit) => limit <= 1000));
  } finally { (globalThis as any).window = previousWindow; }
});

test("cancelling an unmounted list suppresses pending state updates", async () => {
  const result = deferred<ListPage<Item>>();
  let changed = 0;
  const list = new PagedList<Item>(() => result.promise, () => changed++);
  const request = list.refresh();
  list.cancel();
  const before = changed;
  result.resolve(page([1]));
  await request;
  assert.equal(changed, before);
});
