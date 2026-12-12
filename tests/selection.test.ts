import { test } from "node:test";
import assert from "node:assert/strict";
import { selectIds } from "../src/lib/selection.ts";

test("selection toggles by stable ID and shift selects the current sorted range", () => {
  const order = [40, 10, 30, 20];
  assert.deepEqual([...selectIds(new Set([40]), order, 30, 40)], [40, 30]);
  assert.deepEqual([...selectIds(new Set([40, 30]), order, 40, 40)], [30]);
  assert.deepEqual([...selectIds(new Set([40]), order, 20, 10, true)], [10, 30, 20]);
  assert.deepEqual([...selectIds(new Set([40]), order, 20, 10, true, true)], [40, 10, 30, 20]);
});

test("a removed anchor falls back to one toggle and unknown rows cannot become selected", () => {
  assert.deepEqual([...selectIds(new Set([1]), [1, 3], 3, 2, true)], [1, 3]);
  assert.deepEqual([...selectIds(new Set([1]), [1, 3], 9, 1, true)], [1]);
});
