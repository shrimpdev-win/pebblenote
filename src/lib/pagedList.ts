export interface ListPage<T> { items: T[]; nextOffset: number | null }
export type PageLoader<T> = (offset: number, limit: number) => Promise<ListPage<T>>;
export interface ListState<T> {
  items: T[];
  nextOffset: number | null;
  loading: boolean;
  error: string | null;
}

/** Owns request generations so obsolete responses cannot mutate a newer query. */
export class PagedList<T extends { id: number }> {
  state: ListState<T> = { items: [], nextOffset: null, loading: false, error: null };
  private generation = 0;
  private loader: PageLoader<T>;
  private changed: (state: ListState<T>) => void;
  private pageSize: number;

  constructor(loader: PageLoader<T>, changed: (state: ListState<T>) => void, pageSize = 50) {
    this.loader = loader;
    this.changed = changed;
    this.pageSize = pageSize;
  }

  private publish(patch: Partial<ListState<T>>) {
    this.state = { ...this.state, ...patch };
    this.changed(this.state);
  }

  cancel() { this.generation++; }

  reset(loader: PageLoader<T>) {
    this.cancel();
    this.loader = loader;
    this.publish({ items: [], nextOffset: null, error: null, loading: false });
    return this.refresh(this.pageSize);
  }

  async refresh(keep = Math.max(this.pageSize, this.state.items.length), selectedId: number | null = null) {
    const generation = ++this.generation;
    const loader = this.loader;
    this.publish({ loading: true, error: null });
    try {
      let nextOffset: number | null = 0;
      const items = new Map<number, T>();
      do {
        const offset: number = nextOffset;
        const page = await loader(offset, Math.min(999, items.size < keep ? keep - items.size : this.pageSize));
        if (generation !== this.generation) return;
        page.items.forEach((item) => items.set(item.id, item));
        nextOffset = page.nextOffset;
        if (nextOffset !== null && nextOffset <= offset) throw new Error("Invalid page continuation");
      } while (nextOffset !== null && (items.size < keep || (selectedId !== null && !items.has(selectedId))));
      this.publish({ items: [...items.values()], nextOffset });
    } catch (error) {
      if (generation === this.generation) this.publish({ error: String(error) });
    } finally {
      if (generation === this.generation) this.publish({ loading: false });
    }
  }

  async loadMore() {
    if (this.state.loading || this.state.nextOffset === null) return;
    const generation = ++this.generation;
    const offset = this.state.nextOffset;
    const loader = this.loader;
    this.publish({ loading: true, error: null });
    try {
      const page = await loader(offset, this.pageSize);
      if (generation !== this.generation) return;
      if (page.nextOffset !== null && page.nextOffset <= offset) throw new Error("Invalid page continuation");
      const items = new Map(this.state.items.map((item) => [item.id, item]));
      page.items.forEach((item) => items.set(item.id, item));
      this.publish({ items: [...items.values()], nextOffset: page.nextOffset });
    } catch (error) {
      if (generation === this.generation) this.publish({ error: String(error) });
    } finally {
      if (generation === this.generation) this.publish({ loading: false });
    }
  }
}
