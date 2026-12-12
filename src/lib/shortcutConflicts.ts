import type { Key } from "../i18n";

/**
 * Well-known shortcuts of other apps (PRD-0.2 C-02). A global shortcut takes the keys away
 * from every app, so the welcome screen and the shortcut settings warn before that surprises
 * anyone. Keys use the stored accelerator form: Ctrl, Alt, Shift, Super, then the key.
 */
const KNOWN: Record<string, Key> = {
  "Ctrl+Shift+V": "conflict.pastePlain",
  "Ctrl+Shift+N": "conflict.incognito",
  "Ctrl+Shift+H": "conflict.replaceInFiles",
  "Ctrl+Shift+T": "conflict.reopenTab",
  "Ctrl+Shift+S": "conflict.saveAs",
  "Ctrl+Shift+Z": "conflict.redo",
  "Ctrl+Shift+F": "conflict.findInFiles",
  "Ctrl+Shift+P": "conflict.commandPalette",
  "Ctrl+Shift+C": "conflict.devtools",
  "Ctrl+Shift+I": "conflict.devtools",
  "Ctrl+Shift+Escape": "conflict.system",
  "Ctrl+Alt+V": "conflict.pasteSpecial",
  "Ctrl+Alt+Delete": "conflict.system",
};
const BASIC_EDITING = new Set(["A", "C", "F", "N", "O", "P", "S", "T", "V", "W", "X", "Y", "Z"]);
const MODIFIERS = ["Ctrl", "Alt", "Shift", "Super"];

function canonical(accelerator: string): string {
  const parts = accelerator.split("+").map((part) => part.trim()).filter(Boolean)
    .map((part) => ({ control: "Ctrl", ctrl: "Ctrl", alt: "Alt", shift: "Shift", super: "Super", win: "Super", meta: "Super", esc: "Escape", del: "Delete" })[part.toLowerCase()] ?? part);
  const mods = MODIFIERS.filter((mod) => parts.includes(mod));
  const keys = parts.filter((part) => !MODIFIERS.includes(part)).map((key) => (key.length === 1 ? key.toUpperCase() : key));
  return [...mods, ...keys].join("+");
}

/** The i18n key describing what this shortcut takes away from other apps, if anything. */
export function shortcutConflict(accelerator: string | undefined): Key | null {
  if (!accelerator) return null;
  const key = canonical(accelerator);
  if (KNOWN[key]) return KNOWN[key];
  const parts = key.split("+");
  if (parts.length === 2 && parts[0] === "Ctrl" && BASIC_EDITING.has(parts[1])) return "conflict.basicEditing";
  if (parts.includes("Super")) return "conflict.windows";
  return null;
}
