import type { CSSProperties } from "react";
import type { NoteColor } from "./api";

const PRESETS = ["yellow", "blue", "pink", "green", "purple", "gray"];

/** Text entry accepts RGB shorthand; only six-digit RGB is sent to storage. */
export function normalizeHex(value: string): `#${string}` | null {
  const raw = value.trim().replace(/^#/, "");
  if (/^[\da-f]{3}$/i.test(raw)) return `#${raw.split("").map((c) => c + c).join("").toUpperCase()}`;
  return /^[\da-f]{6}$/i.test(raw) ? `#${raw.toUpperCase()}` : null;
}

export function rgbOf(color: string): [number, number, number] {
  const hex = normalizeHex(color) ?? "#FFFFFF";
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

export function mixColor(background: string, foreground: string, amount: number): `#${string}` {
  const bg = rgbOf(background), fg = rgbOf(foreground);
  const ratio = Math.max(0, Math.min(1, amount));
  return `#${bg.map((n, i) => Math.round(n + (fg[i] - n) * ratio).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

function luminance(color: string): number {
  const channels = rgbOf(color).map((v) => {
    const n = v / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

export function contrastRatio(first: string, second: string): number {
  const a = luminance(first), b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Pick the higher-contrast black/white text, including saturated custom colours. */
export function contrastText(background: string): "#000000" | "#FFFFFF" {
  const light = luminance(background);
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#FFFFFF";
}

/** Preserve an automatic text colour when readable; otherwise move it toward
 * black/white. Check the final rounded RGB value, not unrounded blend channels.
 * Explicit user text colours are never passed through this correction. */
export function ensureContrast(preferred: string, background: string): `#${string}` {
  const fallback = contrastText(background);
  const original = mixColor(preferred, fallback, 0);
  if (contrastRatio(original, background) >= 4.5) return original;
  // Below-threshold colours cross 4.5 once on the way to the optimal endpoint.
  // Find the first readable 1% step without a linear scan on card rendering.
  let low = 1, high = 100;
  while (low < high) {
    const step = Math.floor((low + high) / 2);
    if (contrastRatio(mixColor(preferred, fallback, step / 100), background) >= 4.5) high = step;
    else low = step + 1;
  }
  return mixColor(preferred, fallback, low / 100);
}

export function cssColorHex(property: string, fallback = "#FFFFFF"): `#${string}` {
  if (typeof document === "undefined") return normalizeHex(fallback) ?? "#FFFFFF";
  const raw = getComputedStyle(document.documentElement).getPropertyValue(property).trim();
  return cssRgbHex(raw) ?? normalizeHex(fallback) ?? "#FFFFFF";
}

/** RGB channels for an opaque picker preview; never changes the original document style. */
export function cssRgbHex(raw: string): `#${string}` | null {
  const hex = normalizeHex(raw);
  if (hex) return hex;
  const rgb = raw.trim().match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)\s*(?:[,/]\s*(?:0(?:\.\d+)?|1(?:\.0+)?))?\s*\)$/i);
  if (rgb) return `#${rgb.slice(1, 4).map((n) => Math.min(255, Number(n)).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
  return null;
}

export function notePaper(color: NoteColor | string): string {
  return normalizeHex(color) ?? `var(--note-${PRESETS.includes(color) ? color : "yellow"})`;
}

export function noteBar(color: NoteColor | string): string {
  return normalizeHex(color) ?? `var(--note-${PRESETS.includes(color) ? color : "yellow"}-bar)`;
}

export function noteColorHex(color: NoteColor | string): `#${string}` {
  return normalizeHex(color) ?? cssColorHex(`--note-${PRESETS.includes(color) ? color : "yellow"}`, "#FFF7D1");
}

export function noteColorStyle(color: NoteColor | string): CSSProperties {
  const hex = normalizeHex(color);
  const style: Record<string, string> = { "--note-bg": notePaper(color), "--note-bar": noteBar(color) };
  if (hex) {
    const ink = contrastText(hex);
    const surfaceInk = ink === "#000000" ? "#FFFFFF" : "#000000";
    const muted = ensureContrast(mixColor(hex, ink, 0.78), hex);
    const surface = (overlay: string, amount: number) => {
      const preferred = mixColor(hex, overlay, amount);
      return contrastRatio(ink, preferred) >= 4.5 && contrastRatio(muted, preferred) >= 4.5
        ? preferred : mixColor(hex, surfaceInk, amount);
    };
    Object.assign(style, {
      "--note-text": ink,
      "--note-accent": ink,
      "--note-bar-text": ink,
      "--note-title-hover": surface(ink, 0.12),
      "--note-hover": surface("#000000", 0.08),
      "--note-active": surface("#000000", 0.14),
      "--note-code-bg": surface("#000000", 0.06),
      "--note-muted": muted,
      "--note-preview-opacity": "1",
      "--note-badge-text": contrastText(mixColor(hex, "#000000", 0.08)),
      "--note-badge-on-text": contrastText(mixColor(hex, "#2B6CFF", 0.16)),
      "--note-link": ink,
    });
  }
  return style as CSSProperties;
}
