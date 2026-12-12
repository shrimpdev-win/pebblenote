// Exercises the actual component handler with a controlled DOM/IPC context.
// These are event-path regression tests, not native IME/WebView2 E2E tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { isComposingKey } from "../src/lib/keyboard.ts";

const source = readFileSync(new URL("../src/flyout/Flyout.tsx", import.meta.url), "utf8");
const handlerSource = source.slice(source.indexOf("const onKeyDown = "), source.indexOf("\n  // Listen on the window:"));
assert.ok(handlerSource.length > 100, "component event handler must be present");
const javascript = ts.transpileModule(handlerSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function harness(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const input = {}, list = {}, button = {};
  const context = {
    isComposingKey, menu: null, preview: null, query: "", current: { id: 5 }, selected: 0,
    items: [{ id: 5 }, { id: 6 }], inputRef: { current: input }, listRef: { current: list },
    previewRef: { current: { focus() { calls.push("focusPreview"); } } },
    document: { body: {}, getElementById: () => ({ getBoundingClientRect: () => ({ left: 1, top: 1 }) }) },
    TABS: [{ id: "all" }, { id: "text" }], tab: "all", hasImage: () => true,
    setTab: () => calls.push("tab"), setSelectedId: () => calls.push("select"), setQuery: () => calls.push("query"),
    setPreview: () => calls.push("preview"), openMenu: () => calls.push("menu"),
    paste: () => calls.push("paste"), pastePlain: () => calls.push("plain"), copy: () => calls.push("copy"),
    togglePin: () => calls.push("pin"), toNote: () => calls.push("note"), saveFile: () => calls.push("save"),
    remove: () => calls.push("delete"), api: { flyoutHide: () => calls.push("hide") }, ...overrides,
  };
  const handler = new Function(...Object.keys(context), `${javascript}; return onKeyDown;`)(...Object.values(context));
  const key = (key: string, extra: Record<string, unknown> = {}) => {
    const event = { key, target: input, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
    handler(event);
    return event;
  };
  return { calls, key, button };
}

test("IME confirmation/candidate keys never trigger clip operations", () => {
  for (const key of ["Enter", "ArrowDown", "ArrowUp", "Escape", " ", "Delete", "Tab"]) {
    for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
      const h = harness();
      const event = h.key(key, composition);
      assert.deepEqual(h.calls, []);
      assert.equal(event.defaultPrevented, false);
    }
  }
  const h = harness();
  h.key("Enter");
  assert.deepEqual(h.calls, ["paste"]);
});

test("Tab retains native focus navigation and Ctrl+Tab switches filters", () => {
  const h = harness();
  assert.equal(h.key("Tab").defaultPrevented, false);
  assert.equal(h.key("Tab", { shiftKey: true }).defaultPrevented, false);
  assert.deepEqual(h.calls, []);
  assert.equal(h.key("Tab", { ctrlKey: true }).defaultPrevented, true);
  assert.deepEqual(h.calls, ["tab"]);
});

test("header button Enter remains native and keyboard context menu is reachable", () => {
  const h = harness();
  assert.equal(h.key("Enter", { target: h.button }).defaultPrevented, false);
  assert.deepEqual(h.calls, []);
  h.key("F10", { shiftKey: true });
  assert.deepEqual(h.calls, ["menu"]);
});

test("browser-default guards do not suppress application Ctrl+P/Ctrl+S", () => {
  const h = harness();
  h.key("p", { ctrlKey: true, defaultPrevented: true });
  h.key("s", { ctrlKey: true, defaultPrevented: true });
  assert.deepEqual(h.calls, ["pin", "save"]);
});

test("preview traps focus and does not dispatch actions behind the dialog", () => {
  const h = harness({ preview: { id: 5 } });
  h.key("Enter");
  h.key("Delete");
  h.key("Tab");
  h.key("Escape");
  assert.deepEqual(h.calls, ["focusPreview", "preview"]);
});
