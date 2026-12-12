/**
 * Line icons for the settings and library navigation (PRD-0.2 D-16). Emoji render differently
 * on Windows 10 and 11 (some are missing on 10), so the navigation draws its own icons.
 */
const PATHS = {
  all: "M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4zM13 13h7v6h-7z",
  open: "M4 5h16v12H4zM8 21h8M12 17v4",
  hidden: "M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6ZM4 4l16 16",
  general: "M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M6 14v6",
  background: "M4 4h16v16H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01",
  shortcuts: "M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10",
  clipboard: "M9 4h6v3H9zM7 5H5v16h14V5h-2M9 12h6M9 16h4",
  data: "M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6",
  help: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01",
};

export type NavIconKind = keyof typeof PATHS;

export function NavIcon({ kind }: { kind: NavIconKind }) {
  return <svg
    aria-hidden="true"
    focusable="false"
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{ flexShrink: 0, verticalAlign: "-3px", marginRight: 8 }}
  >
    <path d={PATHS[kind]} />
  </svg>;
}
