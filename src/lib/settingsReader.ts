/** Share only overlapping reads within one WebView, never completed settings. */
export function createSettingsReader<T>(
  load: () => Promise<T>,
  observe: (changed: () => void) => Promise<unknown>,
) {
  let pending: Promise<T> | undefined;
  let observing: Promise<boolean> | undefined;
  const invalidate = () => { pending = undefined; };

  const ready = () => {
    if (!observing) {
      // One listener lives for this WebView's lifetime. Subscribe before reading
      // so a new consumer cannot join a pre-change request after an event.
      observing = Promise.resolve().then(() => observe(invalidate)).then(
        () => true,
        () => { observing = undefined; return false; },
      );
    }
    return observing;
  };

  const get = async (): Promise<T> => {
    // If events are unavailable, preserve reads without sharing potentially stale
    // work; the next call retries observation. Existing UI stale guards still own
    // whether an earlier caller may apply its response.
    if (!await ready()) return load();
    if (!pending) {
      const request = Promise.resolve().then(load).finally(() => {
        // An old response must not clear a newer read started after invalidation.
        if (pending === request) pending = undefined;
      });
      pending = request;
    }
    return pending;
  };

  const change = <R>(write: () => Promise<R>): Promise<R> => {
    // A read started before OR during a mutation must not be reused by callers
    // after it finishes, including cancellation/failure and native partial success.
    invalidate();
    return Promise.resolve().then(write).finally(invalidate);
  };

  return { get, change };
}
