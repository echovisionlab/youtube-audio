/**
 * Calls `fetcher` and retries only when it throws, such as when a connection
 * resets. Every HTTP response is returned as is, whatever its status. The last
 * thrown error is rethrown once retries run out or `init.signal` aborts.
 */
export declare function fetchWithRetry(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Response>;
//# sourceMappingURL=fetch-retry.d.ts.map