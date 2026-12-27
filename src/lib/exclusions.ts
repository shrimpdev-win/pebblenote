import type { ExclusionCandidate } from "./api";

const MAX_EXE_CHARS = 255;
const MAX_DISPLAY_NAME_CHARS = 80;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const FORBIDDEN_EXE_CHAR_RE = /[\\/:*?"<>|]/;
const RESERVED_WIN_STEMS = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

function endsWithExeAscii(value: string): boolean {
  return value.length >= 4 && value.slice(-4).toLowerCase() === ".exe";
}

function isCliFlagToken(token: string): boolean {
  return token.startsWith("--") || /^-[A-Za-z]+$/.test(token);
}

/**
 * Validates and normalizes an executable basename (`basename.exe`).
 * Mirrors `normalize_exe_name` in `src-tauri/src/exclusions.rs`: accepts valid Windows
 * filenames (including Korean, spaces, `&`, parentheses, apostrophes, and hyphens) while
 * rejecting paths, traversal, CLI arguments, control/Win32-invalid characters, reserved
 * Windows device names, empty stems, and non-`.exe` values.
 */
export function validateSourceExe(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || [...trimmed].length > MAX_EXE_CHARS) return null;
  if (trimmed.includes("..")) return null;
  if (FORBIDDEN_EXE_CHAR_RE.test(trimmed)) return null;
  if (trimmed.length <= 4 || !endsWithExeAscii(trimmed)) return null;

  const stem = trimmed.slice(0, -4);
  if (
    !stem ||
    stem.startsWith(".") ||
    stem.endsWith(".") ||
    /\s$/.test(stem) ||
    stem.trim().length === 0
  ) {
    return null;
  }
  // Reject embedded CLI flags or chained executable tokens.
  const tokens = stem.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    if (endsWithExeAscii(tokens[0])) return null;
    if (tokens.slice(1).some((token) => isCliFlagToken(token) || endsWithExeAscii(token))) {
      return null;
    }
  }
  if (RESERVED_WIN_STEMS.has(stem.toLowerCase())) return null;
  return `${stem}.exe`;
}

export type ManualExeResult =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "valid"; exe: string };

/**
 * Normalizes manual user input from Settings (supporting omitted `.exe` and outer spaces)
 * and validates the result against the basename-only executable contract.
 */
export function prepareManualExeInput(raw: string): ManualExeResult {
  if (CONTROL_CHAR_RE.test(raw)) return { kind: "invalid" };
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "empty" };
  const candidate = endsWithExeAscii(trimmed) ? trimmed : `${trimmed}.exe`;
  const exe = validateSourceExe(candidate);
  return exe ? { kind: "valid", exe } : { kind: "invalid" };
}

/** Case-insensitive lookup matching an executable basename in an exclusion list. */
export function findExcludedApp(list: readonly string[], exe: string): string | null {
  const key = exe.trim().toLowerCase();
  if (!key) return null;
  for (const item of list) {
    if (item.trim().toLowerCase() === key) return item;
  }
  return null;
}

export function hasExcludedApp(list: readonly string[], exe: string): boolean {
  return findExcludedApp(list, exe) !== null;
}

function sanitizeDisplayName(raw: string): string {
  const collapsed = raw.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();
  if (!collapsed) return "";
  const chars = [...collapsed];
  return chars.length > MAX_DISPLAY_NAME_CHARS
    ? chars.slice(0, MAX_DISPLAY_NAME_CHARS).join("").trim()
    : collapsed;
}

/**
 * Validates, deduplicates, and sanitizes candidate apps once per candidate list.
 * Only basename `.exe` entries pass through; no paths or extra metadata are preserved.
 */
export function normalizeExclusionCandidates(
  candidates: readonly ExclusionCandidate[],
): ExclusionCandidate[] {
  const seen = new Set<string>();
  const result: ExclusionCandidate[] = [];

  for (const item of candidates) {
    const exe = validateSourceExe(item.exe);
    if (!exe) continue;
    const key = exe.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const name = sanitizeDisplayName(item.name) || exe.slice(0, -4);
    result.push({ exe, name });
  }
  return result;
}

/**
 * Matches already-normalized candidates by display name or `.exe` substring (case-insensitive)
 * without re-validating, deduplicating, or reallocating candidate objects on every keystroke.
 */
export function matchExclusionCandidates(
  candidates: readonly ExclusionCandidate[],
  query: string,
): readonly ExclusionCandidate[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return candidates;
  return candidates.filter(
    (item) => item.name.toLowerCase().includes(needle) || item.exe.toLowerCase().includes(needle),
  );
}
