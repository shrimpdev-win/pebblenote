/**
 * The three stacked pebbles of the app icon, without its tile. It appears only where a window has
 * nothing of the user's to show yet; the outline takes the text colour, so it works on dark themes.
 */
export function Pebbles({ size = 64 }: { size?: number }) {
  return <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 64 64"
    stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" style={{ display: "block", flexShrink: 0 }}>
    <ellipse cx="32" cy="48" rx="25" ry="9.5" fill="#5ce1e6" />
    <ellipse cx="31" cy="32" rx="19" ry="8" fill="#ff7ab8" />
    <rect x="15" y="8" width="33" height="17" rx="8.5" fill="#ffe14d" transform="rotate(-3 31 16)" />
    <path d="M23 14.5h15M23.5 19h8" stroke="#1b1b1f" />
  </svg>;
}
