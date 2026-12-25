/** Shared line icons keep note and clipboard window controls visually consistent. */
const PATHS = {
  pin: "M8 3h8l-1 6 4 4v2H5v-2l4-4-1-6ZM12 15v6",
  // Keep on top: a bar with an arrow rising to it. Distinct from the pushpin that pins clips.
  top: "M5 4h14M12 20V8M7 13l5-5 5 5",
  close: "m6 6 12 12M18 6 6 18",
  // Horseshoe magnet: attach the note behind the desktop icons.
  magnet: "M5 3h4v8a3 3 0 0 0 6 0V3h4v8a7 7 0 0 1-14 0ZM5 7h4M15 7h4",
  // Gear: opens the note's settings popup.
  settings: "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  // Closed padlock: locks the note against editing.
  lock: "M7 11V7a5 5 0 0 1 10 0v4M5 11h14v10H5Z",
  // List: opens the note library (every note, hidden ones included).
  library: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
};

export function WindowControlIcon({ kind }: { kind: keyof typeof PATHS }) {
  return <svg
    data-window-control-icon={kind}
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
    style={{ display: "block", flexShrink: 0, pointerEvents: "none" }}
  >
    <path d={PATHS[kind]} />
  </svg>;
}
