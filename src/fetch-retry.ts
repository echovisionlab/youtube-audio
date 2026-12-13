// Waits before each retry. Two retries ride out a dropped upstream connection
// without holding the caller for long when the upstream is really down.
const RETRY_DELAYS_MS: readonly number[] = [250, 750];

/**
 * Calls `fetcher` and retries only when it throws, such as when a connection
 * resets. Every HTTP response is returned as is, whatever its status. The last
 * thrown error is rethrown once retries run out or `init.signal` aborts.
 */
export async function fetchWithRetry(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const signal = init.signal ?? undefined;
  for (let retry = 0; ; retry += 1) {
    try {
      return await fetcher(url, init);
    } catch (error) {
      const delay = RETRY_DELAYS_MS[retry];
      if (delay === undefined || signal?.aborted) {
        throw error;
      }
      await waitForRetry(delay, signal);
      if (signal?.aborted) {
        throw error;
      }
    }
  }
}

function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, delay);
    signal?.addEventListener('abort', done, { once: true });
  });
}
