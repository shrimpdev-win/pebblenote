import assert from "node:assert/strict";
import test from "node:test";
import { shortcutConflict } from "../src/lib/shortcutConflicts.ts";

test("default shortcuts that clash with common apps are flagged", () => {
  assert.equal(shortcutConflict("Ctrl+Shift+V"), "conflict.pastePlain");
  assert.equal(shortcutConflict("Ctrl+Shift+N"), "conflict.incognito");
  assert.equal(shortcutConflict("ctrl+shift+v"), "conflict.pastePlain", "case and order do not matter");
  assert.equal(shortcutConflict("Shift+Ctrl+N"), "conflict.incognito");
});

test("basic editing keys and Windows-key combinations warn, rare combinations do not", () => {
  assert.equal(shortcutConflict("Ctrl+C"), "conflict.basicEditing");
  assert.equal(shortcutConflict("Super+V"), "conflict.windows");
  assert.equal(shortcutConflict("Ctrl+Alt+Shift+K"), null);
  assert.equal(shortcutConflict("Ctrl+Shift+F9"), null);
  assert.equal(shortcutConflict(undefined), null);
});
