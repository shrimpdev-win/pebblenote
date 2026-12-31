const FOCUSABLE = "button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex='0']";

/** Keeps Tab and Shift+Tab inside a modal dialog. Call it from the dialog's `onKeyDown`. */
export function trapTab(event: React.KeyboardEvent, container: HTMLElement | null) {
  if (event.key !== "Tab" || event.ctrlKey || event.altKey || event.metaKey || !container) return;
  event.preventDefault();
  const stops = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.tabIndex >= 0);
  const current = stops.indexOf(document.activeElement as HTMLElement);
  const next = current < 0 ? (event.shiftKey ? stops.length - 1 : 0) : (current + (event.shiftKey ? stops.length - 1 : 1)) % stops.length;
  stops[next]?.focus();
}
