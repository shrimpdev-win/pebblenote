/** Delay before each `note_surface_ready` attempt (8 attempts over 8.35s). */
export const SURFACE_READY_RETRY_DELAYS = [0, 100, 250, 500, 1000, 1500, 2000, 3000] as const;

/** Short bounded backoff for transient boot-time IPC reads (4 attempts over 850ms). */
export const BOOT_HYDRATION_RETRY_DELAYS = [0, 100, 250, 500] as const;

export class RetryAbortedError extends Error {
  constructor() {
    super("retry_aborted");
    this.name = "RetryAbortedError";
  }
}

export function isRetryAborted(error: unknown): boolean {
  return error instanceof RetryAbortedError;
}

export interface RetryOptions {
  delays: readonly number[];
  signal?: AbortSignal;
  shouldRetry?: (error: unknown) => boolean;
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new RetryAbortedError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(new RetryAbortedError());
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Retries an async operation with explicit backoff delays and immediate AbortSignal cancellation. */
export async function retryWithBackoff<T>(
  operation: (attempt: number) => Promise<T>,
  { delays, signal, shouldRetry }: RetryOptions,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (signal?.aborted) throw new RetryAbortedError();
    if (delays[attempt] > 0) await waitMs(delays[attempt], signal);
    if (signal?.aborted) throw new RetryAbortedError();
    try {
      return await operation(attempt);
    } catch (error) {
      if (signal?.aborted || isRetryAborted(error)) throw new RetryAbortedError();
      lastError = error;
      const hasMore = attempt < delays.length - 1;
      if (!hasMore || (shouldRetry && !shouldRetry(error))) throw error;
    }
  }
  throw lastError;
}

export function readNoteGeneration(): string | undefined {
  return (window as Window & { __PEBBLE_NOTE_GENERATION__?: string }).__PEBBLE_NOTE_GENERATION__;
}
