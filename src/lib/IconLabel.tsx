/** A leading pictograph used as an icon in a translated label ("🖼 Background image"). */
const LEADING_ICON = /^(?:\p{Extended_Pictographic}|[\u2190-\u21FF\uFF0B])\uFE0F?\s+/u;

/** The label without its icon, for `aria-label` and other names (PRD-0.2 D-12). */
export function plainLabel(label: string): string {
  return label.replace(LEADING_ICON, "");
}

/** Shows the icon but keeps it out of the accessible name, which screen readers read aloud. */
export function IconLabel({ text }: { text: string }) {
  const icon = LEADING_ICON.exec(text)?.[0];
  if (!icon) return <>{text}</>;
  return <><span aria-hidden="true">{icon}</span>{text.slice(icon.length)}</>;
}
