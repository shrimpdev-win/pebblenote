/** IDs, not row positions, survive sorting, pagination and live refreshes. */
export function selectIds(selected: ReadonlySet<number>, ordered: readonly number[], id: number, anchor: number | null, range = false, additive = false): Set<number> {
  if (!ordered.includes(id)) return new Set(selected);
  const start = anchor === null ? -1 : ordered.indexOf(anchor);
  if (range && start >= 0) {
    const end = ordered.indexOf(id);
    return new Set([...(additive ? selected : []), ...ordered.slice(Math.min(start, end), Math.max(start, end) + 1)]);
  }
  const next = new Set(selected);
  if (next.has(id)) next.delete(id); else next.add(id);
  return next;
}
