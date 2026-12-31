/**
 * The SDKs repeat a failed request by themselves, without a word, and may wait
 * a minute before each try. This tells the person what is going on.
 */
export const MAX_SDK_RETRIES = 2;

export type OnRetry = (reason: string) => void;

function reasonFor(status: number): string | null {
  if (status === 429) return "is limiting requests (429)";
  if (status === 408 || status === 409 || status >= 500) return `is busy or has a problem (${status})`;
  return null;
}

/** A fetch that reports each failure the SDK will follow with another try. */
export function reportingFetch(): { fetch: typeof fetch; listen: (onRetry: OnRetry | undefined) => void } {
  let onRetry: OnRetry | undefined;
  let tries = 0;
  return {
    listen: (listener) => {
      onRetry = listener;
      tries = 0;
    },
    fetch: async (input, init) => {
      const willRetry = tries++ < MAX_SDK_RETRIES;
      try {
        const response = await fetch(input, init);
        const reason = reasonFor(response.status);
        if (reason && willRetry && response.headers.get("x-should-retry") !== "false") onRetry?.(reason);
        return response;
      } catch (error) {
        if (willRetry && !init?.signal?.aborted) onRetry?.("could not be reached");
        throw error;
      }
    },
  };
}
