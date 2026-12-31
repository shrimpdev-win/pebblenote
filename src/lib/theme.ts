import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState } from "react";
import { settingsApi, type AppSettings, type ClipboardColors } from "./api";
import { contrastText, cssColorHex, ensureContrast, mixColor, normalizeHex } from "./colors";
import { BOOT_HYDRATION_RETRY_DELAYS, isRetryAborted, retryWithBackoff } from "./retry";

const BASE_FONT_PX = 13;
/** Windows that get the native Mica backdrop (src-tauri/src/panels.rs). */
const MICA_WINDOWS = ["library", "settings"];

/** The clipboard window and the two popups that open beside it share its custom colours. */
const CLIPBOARD_WINDOWS = ["flyout", "tagpanel", "bulkpanel"];

/** Inline overrides belong only to the clipboard windows. Removing every owned token
 * first lets any of the five themes (and the OS colour preference) take over again. */
const CLIPBOARD_TOKENS = [
  "--panel", "--panel-bg", "--panel-solid", "--card", "--input-bg", "--code-bg",
  "--text", "--sub", "--line", "--line-strong", "--panel-border", "--kbd-border",
  "--hover", "--accent", "--accent-soft", "--on-accent", "--danger-text", "--warn-bg", "--warn-text", "color-scheme",
];

function applyClipboardColors(colors: ClipboardColors | undefined) {
  const style = document.documentElement.style;
  for (const token of CLIPBOARD_TOKENS) style.removeProperty(token);
  const background = normalizeHex(colors?.background ?? "");
  const text = normalizeHex(colors?.text ?? "");
  const accent = normalizeHex(colors?.accent ?? "");
  if (!background && !text && !accent) return;

  const paper = background ?? cssColorHex("--panel-solid");
  const ink = text ?? (background ? contrastText(paper) : cssColorHex("--text", "#1B1B1F"));
  const surfaceInk = contrastText(paper) === "#000000" ? "#FFFFFF" : "#000000";
  const set = (token: string, value: string) => style.setProperty(token, value);
  if (background) {
    const darkPaper = contrastText(paper) === "#FFFFFF";
    for (const token of ["--panel", "--panel-bg", "--panel-solid", "--card", "--input-bg", "--code-bg"]) set(token, paper);
    set("color-scheme", darkPaper ? "dark" : "light");
    // Red remains a destructive-action signal, regardless of a custom text/accent.
    set("--danger-text", ensureContrast(darkPaper ? "#FF9B96" : "#B42318", paper));
    // System warnings retain a readable surface independently of custom paper.
    set("--warn-bg", darkPaper ? "#45371C" : "#FFF1CC");
    set("--warn-text", darkPaper ? "#FFD27A" : "#7A4D00");
  }
  if (background || text) {
    set("--text", ink);
    set("--sub", ensureContrast(mixColor(paper, ink, 0.78), paper));
    set("--line", mixColor(paper, ink, 0.2));
    for (const token of ["--line-strong", "--panel-border", "--kbd-border"]) set(token, mixColor(paper, ink, 0.38));
    set("--hover", mixColor(paper, background ? surfaceInk : ink, 0.1));
  }
  if (accent || background) {
    // Without an explicit accent, use readable automatic ink over a custom surface.
    const highlight = accent ?? contrastText(paper);
    set("--accent", highlight);
    set("--on-accent", contrastText(highlight));
    set("--accent-soft", mixColor(paper, background ? surfaceInk : highlight, 0.14));
  }
}

/** Current root zoom factor applied for the text size setting (1 when unscaled). */
export function uiZoom(): number {
  const z = parseFloat(document.documentElement.style.zoom);
  return Number.isFinite(z) && z > 0 ? z : 1;
}

/** Applies the user's theme, light/dark mode and text size (PRD F6-1) to this window and follows changes. */
export function useTheme() {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let disposed = false;
    let receivedChange = false;
    let appliedAppearance = "";
    let clipboardColors: ClipboardColors | undefined;
    const label = getCurrentWindow().label;
    const micaWindow = MICA_WINDOWS.includes(label);
    const clipboardWindow = CLIPBOARD_WINDOWS.includes(label);
    const apply = (s: Pick<AppSettings, "theme" | "mode" | "fontSize" | "noteTitleAlwaysVisible" | "windowMica" | "micaSupported" | "clipboardColors">) => {
      if (disposed) return;
      const root = document.documentElement;
      // Title visibility is independent of the painted surface: updating it must
      // not restart the editor or its native surface-readiness handshake.
      root.toggleAttribute("data-note-title-always-visible", label.startsWith("note-") && s.noteTitleAlwaysVisible === true);
      const appearance = JSON.stringify([s.theme, s.mode, s.fontSize, s.windowMica, s.micaSupported, clipboardWindow ? s.clipboardColors : undefined]);
      if (appearance === appliedAppearance) return;
      appliedAppearance = appearance;
      // data-skin selects the design theme (styles/skins.css); fluent is the token default.
      if (s.theme && s.theme !== "fluent") root.dataset.skin = s.theme;
      else delete root.dataset.skin;
      if (s.theme === "fluent" && s.mode && s.mode !== "system") root.dataset.theme = s.mode;
      else delete root.dataset.theme;
      // Native Mica sits behind the page; data-mica makes window/panel backgrounds translucent.
      if (micaWindow && s.theme === "fluent" && s.windowMica && s.micaSupported) root.dataset.mica = "";
      else delete root.dataset.mica;
      // Layouts are designed for 13px text; zoom scales every window to the chosen size.
      // (Kept over rem-based sizing: every module uses px.) Side effects are handled where
      // they matter: window roots use `height: 100%` (html/body/#root are 100%) instead of
      // `100vh`, and client coordinates are divided by uiZoom() before use as CSS px.
      root.style.zoom = s.fontSize && s.fontSize !== BASE_FONT_PX ? String(s.fontSize / BASE_FONT_PX) : "";
      if (clipboardWindow) {
        clipboardColors = s.clipboardColors;
        applyClipboardColors(clipboardColors);
      }
      setVersion((previous) => previous + 1);
    };
    const controller = new AbortController();
    const off = listen<AppSettings>("settings://changed", (e) => {
      receivedChange = true;
      controller.abort();
      apply(e.payload);
    });
    void off.catch(() => {}).then(() =>
      retryWithBackoff(() => settingsApi.getAll(), {
        delays: BOOT_HYDRATION_RETRY_DELAYS,
        signal: controller.signal,
      }),
    ).then((settings) => {
      if (!disposed && !receivedChange) apply(settings);
    }).catch((error) => {
      // The bundled CSS remains a usable fallback when settings cannot be read.
      if (!disposed && !receivedChange && !isRetryAborted(error)) setVersion((previous) => previous || 1);
    });
    const preference = window.matchMedia("(prefers-color-scheme: dark)");
    const changed = () => {
      if (disposed) return;
      if (clipboardWindow) applyClipboardColors(clipboardColors);
      setVersion((previous) => previous ? previous + 1 : 0);
    };
    preference.addEventListener("change", changed);
    return () => {
      disposed = true;
      controller.abort();
      preference.removeEventListener("change", changed);
      void off.then((f) => f()).catch(() => {});
    };
  }, []);
  return version;
}
