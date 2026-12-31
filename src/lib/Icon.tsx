/**
 * The one icon family of every window: 24-unit grid, 1.8 stroke, the colour of the text around it.
 * Emoji and text symbols look different on Windows 10 and 11 and ignore the theme, so the UI
 * never uses them as icons. One meaning keeps one icon in all windows.
 */
const PATHS = {
  // Window buttons
  close: "m6 6 12 12M18 6 6 18",
  settings: "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  lock: "M7 11V7a5 5 0 0 1 10 0v4M5 11h14v10H5Z",
  unlock: "M7 11V7a5 5 0 0 1 9.9-1M5 11h14v10H5Z",
  /** The note library: a stack of notes. */
  library: "M8 3h13v9l-5 5H8ZM16 17v-5h5M4 7v14h12",

  // Where a window sits
  window: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 9h18",
  /** Always on top: a bar with an arrow rising to it. The pushpin only ever means "keep this clip". */
  top: "M5 4h14M12 20V8M7 13l5-5 5 5",
  desk: "M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 21h8M12 17v4",

  // What a clip is
  text: "M5 7V5h14v2M12 5v14M9 19h6",
  link: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
  email: "M3 6h18v12H3ZM3.5 6.5 12 13l8.5-6.5",
  color: "M12 3c3.5 4 6 7 6 10.5a6 6 0 0 1-12 0C6 10 8.5 7 12 3Z",
  code: "m8 7-5 5 5 5M16 7l5 5-5 5",
  image: "M4 4h16v16H4ZM4 16l5-5 4 4 3-3 4 4M15 9h.01",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6",
  folder: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",

  // Actions
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
  check: "M20 6 9 17l-5-5",
  search: "M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13ZM20 20l-4.6-4.6",
  /** A clipboard whose content leaves it. */
  paste: "M9 3h6v4H9ZM15 5h3v5M9 5H6v16h6M13 16h8M18 13l3 3-3 3",
  copy: "M11 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1",
  pin: "M8 3h8l-1 6 4 4v2H5v-2l4-4-1-6ZM12 15v6",
  unpin: "M8 3h8l-1 6 4 4v2H5v-2l4-4-1-6ZM12 15v6M3 3l18 18",
  tag: "M12 2H2v10l9.29 9.29a1 1 0 0 0 1.41 0l6.59-6.59a1 1 0 0 0 0-1.41ZM7 7h.01",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7",
  edit: "M4 20h4L19 9l-4-4L4 16ZM12.5 7.5l4 4",
  /** Pick several items: one ticked line, one still open. */
  select: "m3 6.5 2 2L8.5 5M12.5 7H21M3 14.5h5.5V20H3ZM12.5 17H21",
  archive: "M3 4h18v5H3ZM5 9v11h14V9M10 13h4",
  more: "M5 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2ZM12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2ZM19 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z",
  hide: "M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6ZM4 4l16 16",
  fit: "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7",
  external: "M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  moveDown: "M12 3v12M7 10l5 5 5-5M5 20h14",
  chevronDown: "m6 9 6 6 6-6",
  chevronRight: "m9 6 6 6-6 6",

  // Note formatting
  checklist: "m3 6 1.5 1.5 3-3M3 17l1.5 1.5 3-3M12 6.5h9M12 17.5h9",
  bullets: "M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01",
  numbers: "M10 6h11M10 12h11M10 18h11M4 4.5 5.5 4v5M4 9h3M4 15.5c.3-1.7 3-1.7 3 0 0 1.3-3 2-3 4.5h3",

  // States
  warning: "M12 4 2.8 20h18.4ZM12 10v5M12 17.5h.01",
  pause: "M8 5v14M16 5v14",

  // Sections
  all: "M4 4h6v6H4ZM14 4h6v6h-6ZM4 14h6v6H4ZM14 14h6v6h-6Z",
  note: "M5 4h14v11l-5 5H5ZM14 20v-5h5",
  clipboard: "M9 4h6v3H9ZM7 5H5v16h14V5h-2M9 12h6M9 16h4",
  keyboard: "M3 6h18v12H3ZM7 10h.01M11 10h.01M15 10h.01M7 14h10",
  data: "M5 4h11l3 3v13H5ZM8 4v5h7V4M8 20v-6h8v6",
  help: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01",
};

export type IconName = keyof typeof PATHS;

/** Decorative: the control around it carries the name. `filled` marks a state that is on (a pinned clip). */
export function Icon({ name, size = 16, filled = false }: { name: IconName; size?: number; filled?: boolean }) {
  return <svg
    data-icon={name}
    aria-hidden="true"
    focusable="false"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill={filled ? "currentColor" : "none"}
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{ display: "block", flexShrink: 0, pointerEvents: "none" }}
  >
    <path d={PATHS[name]} />
  </svg>;
}
