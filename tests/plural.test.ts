import assert from "node:assert/strict";
import test from "node:test";
import { singular } from "../src/i18n/plural.ts";

test("English counts of one use the singular noun (PRD-0.2 D-14)", () => {
  assert.equal(singular("Kept for 1 days"), "Kept for 1 day");
  assert.equal(singular("🖼 Image note (1 images)"), "🖼 Image note (1 image)");
  assert.equal(singular(" (1 missing images skipped)"), " (1 missing image skipped)");
  assert.equal(singular("Deleted 1 items."), "Deleted 1 item.");
  assert.equal(singular("Applied to 1 notes"), "Applied to 1 note");
  assert.equal(singular("1 min ago"), "1 min ago");
  assert.equal(singular("Saved background 1"), "Saved background 1");
  assert.equal(singular("Deleted 11 items."), "Deleted 11 items.");
});
