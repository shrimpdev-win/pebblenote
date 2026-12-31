/**
 * Ref callback for a row that scrolls sideways (the formatting toolbar, the compact shelf): a
 * mouse wheel moves it. The wheel is taken only while the row can still move, so the page keeps
 * it otherwise. React's own `onWheel` is passive and cannot prevent the default.
 */
export function sidewaysWheel(row: HTMLElement | null) {
  if (!row) return;
  const onWheel = (event: WheelEvent) => {
    // A sideways gesture already scrolls the row by itself.
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const next = Math.max(0, Math.min(row.scrollWidth - row.clientWidth, row.scrollLeft + event.deltaY));
    if (Math.abs(next - row.scrollLeft) < 1) return;
    event.preventDefault();
    row.scrollLeft = next;
  };
  row.addEventListener("wheel", onWheel, { passive: false });
  return () => row.removeEventListener("wheel", onWheel);
}
