import { useEffect, useRef, useState } from "react";
import { PagedList, type ListState, type PageLoader } from "./pagedList";

export function usePagedList<T extends { id: number }>(scope: string, loader: PageLoader<T>, enabled = true) {
  const [view, setView] = useState<{ scope: string; state: ListState<T> }>(() => ({
    scope, state: { items: [], nextOffset: null, loading: true, error: null },
  }));
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const controllerRef = useRef<PagedList<T> | null>(null);
  const scopeRef = useRef(scope);
  const appliedScope = useRef<string | null>(null);
  const wasEnabled = useRef(enabled);
  if (!controllerRef.current) {
    controllerRef.current = new PagedList(loader, (state) => setView({ scope: scopeRef.current, state }));
  }
  const controller = controllerRef.current;
  useEffect(() => {
    scopeRef.current = scope;
    if (enabled) {
      if (!wasEnabled.current && appliedScope.current === scope) void controller.refresh();
      else {
        appliedScope.current = scope;
        void controller.reset(loaderRef.current);
      }
    }
    wasEnabled.current = enabled;
    return () => controller.cancel();
  }, [controller, scope, enabled]);
  // A filter changes during render, before its effect. Never display old rows with new actions.
  const state = view.scope === scope ? view.state : { items: [], nextOffset: null, loading: true, error: null };
  return { ...state, controller };
}
