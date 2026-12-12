import { useEffect, useState } from "react";
import { selectIds } from "./selection";

type Selection = { scope: string; active: boolean; ids: Set<number>; anchor: number | null };
const empty = (scope: string): Selection => ({ scope, active: false, ids: new Set(), anchor: null });

export function useSelection(scope: string, ordered: number[], settled: boolean) {
  const [state, setState] = useState(() => empty(scope));
  const current = state.scope === scope ? state : empty(scope);
  const available = new Set(ordered);
  const ids = new Set([...current.ids].filter((id) => available.has(id)));
  useEffect(() => {
    if (!settled) return;
    const available = new Set(ordered);
    setState((prev) => {
      if (prev.scope !== scope) return empty(scope);
      const ids = new Set([...prev.ids].filter((id) => available.has(id)));
      return ids.size === prev.ids.size ? prev : { ...prev, ids };
    });
  }, [scope, ordered, settled]);
  return {
    active: current.active, ids,
    start: () => setState((prev) => ({ ...(prev.scope === scope ? prev : empty(scope)), active: true })),
    finish: () => setState(empty(scope)),
    clear: () => setState({ ...empty(scope), active: true }),
    all: () => setState({ scope, active: true, ids: new Set(ordered), anchor: ordered[0] ?? null }),
    choose: (id: number, range = false, additive = false, fallbackAnchor: number | null = null) => {
      setState((prev) => {
        const old = prev.scope === scope ? prev : empty(scope);
        const anchor = old.anchor ?? fallbackAnchor;
        return { scope, active: true, ids: selectIds(old.ids, ordered, id, anchor, range, additive), anchor: range && anchor !== null ? anchor : id };
      });
    },
    remove: (done: number[]) => setState((prev) => prev.scope === scope
      ? { ...prev, ids: new Set([...prev.ids].filter((id) => !done.includes(id))) } : prev),
  };
}
