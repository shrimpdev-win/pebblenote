/** "Super" is the token the shortcut parser expects; users know it as the Windows key. */
export function displayAccelerator(acc: string): string {
  return acc.replace(/\bSuper\b/g, "Win");
}

/** Friendly labels for stored key tokens (also covers older e.code-style values). */
const TOKEN_LABELS: Record<string, string> = {
  Super: "Win",
  Up: "↑",
  Down: "↓",
  Left: "←",
  Right: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  PageUp: "PgUp",
  PageDown: "PgDn",
  Insert: "Ins",
  Delete: "Del",
  PrintScreen: "PrtSc",
  NumAdd: "Num ＋",
  NumSubtract: "Num -",
  NumMultiply: "Num *",
  NumDivide: "Num /",
  NumDecimal: "Num .",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
};

/** Splits a stored accelerator into display labels ("Ctrl+BracketLeft" -> ["Ctrl", "["]). */
export function acceleratorLabels(acc: string): string[] {
  return displayAccelerator(acc)
    .split("+")
    .map((k) => k.trim())
    .filter(Boolean)
    .map((k) => TOKEN_LABELS[k] ?? (/^Num(?:pad)?(\d)$/.exec(k) ? `Num ${k.slice(-1)}` : k));
}
