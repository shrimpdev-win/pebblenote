/** Rejects a request that was replaced by a newer one before it could start. */
export class Superseded extends Error {
  constructor() {
    super("superseded");
  }
}

/**
 * Coalesces bursts of requests. A task arriving while another runs waits; if a newer one
 * arrives before it starts, the waiting one is dropped. Searches therefore start at once when
 * idle, and fast typing costs one running query plus the newest input (PRD-0.2 B-06). A wait
 * never exceeds `maxWaitMs`, so one slow or stuck request cannot hold back a newer search.
 */
export class LatestOnly {
  private running = 0;
  private waiting: { start: () => void; drop: () => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private maxWaitMs: number;

  constructor(maxWaitMs = 100) {
    this.maxWaitMs = maxWaitMs;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    if (this.running === 0) return this.start(task);
    this.dropWaiting();
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        if (this.waiting?.start !== start) return;
        clearTimeout(this.waiting.timer);
        this.waiting = null;
        this.start(task).then(resolve, reject);
      };
      this.waiting = { start, drop: () => reject(new Superseded()), timer: setTimeout(start, this.maxWaitMs) };
    });
  }

  private dropWaiting() {
    const waiting = this.waiting;
    if (!waiting) return;
    clearTimeout(waiting.timer);
    this.waiting = null;
    waiting.drop();
  }

  private start<T>(task: () => Promise<T>): Promise<T> {
    this.running++;
    let promise: Promise<T>;
    try {
      promise = task();
    } catch (error) {
      promise = Promise.reject(error);
    }
    const done = () => {
      this.running--;
      if (this.running === 0) this.waiting?.start();
    };
    promise.then(done, done);
    return promise;
  }
}
