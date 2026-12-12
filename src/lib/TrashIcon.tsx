/** Monochrome SVG keeps destructive icons red; platform emoji ignore CSS color. */
export function TrashIcon({ color = "var(--danger-text)" }: { color?: string }) {
  return <svg aria-hidden="true" focusable="false" data-trash-icon="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: "-0.15em", flexShrink: 0 }}>
    <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7" />
  </svg>;
}
