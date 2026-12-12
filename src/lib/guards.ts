/**
 * Suppresses browser behaviour that makes no sense in a desktop app: the default WebView2
 * context menu (뒤로 / 새로 고침 / 인쇄 / 검사) and navigation / print / find shortcuts.
 * Editable fields keep their native menu so cut / copy / paste still work there.
 */
function isEditable(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  return !!el?.closest("input, textarea, [contenteditable='true'], .ProseMirror");
}

const BLOCKED_CTRL_KEYS = new Set(["r", "p", "f", "g", "j", "s", "o", "n"]);

export function installGuards() {
  document.addEventListener("contextmenu", (e) => {
    if (!isEditable(e.target)) e.preventDefault();
  });
  document.addEventListener("keydown", (e) => {
    // Meta is the Windows key here, not an alias for Ctrl. Leave OS shortcuts alone.
    if (e.metaKey) return;
    const key = e.key.toLowerCase();
    const ctrl = e.ctrlKey;
    const blocked =
      e.key === "F5" ||
      e.key === "F3" ||
      e.key === "F7" ||
      e.key === "BrowserBack" ||
      e.key === "BrowserForward" ||
      (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) ||
      (ctrl && !e.altKey && BLOCKED_CTRL_KEYS.has(key));
    // App handlers (e.g. Ctrl+P = pin in the flyout) still receive the event; only the browser default is cancelled.
    if (blocked) e.preventDefault();
  });
}
