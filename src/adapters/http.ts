const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function getAdapterRetryDelayMs(res: Response, attempt: number): number {
  const retryAfter = res.headers.get('retry-after');
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (!Number.isNaN(seconds) && seconds >= 0) {
      return Math.min(30000, Math.max(50, seconds * 1000));
    }
  }
  if (res.status === 429) {
    return 1000 * (attempt + 1);
  }
  return 400 * (attempt + 1);
}

/**
 * Performs fetch with bounded retries on transient gateway, rate-limit (429), or network failures.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  maxRetries = 2
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!RETRYABLE_STATUSES.has(res.status) || attempt === maxRetries) {
        return res;
      }
      await new Promise((resolve) => setTimeout(resolve, getAdapterRetryDelayMs(res, attempt)));
      continue;
    } catch (err) {
      lastError = err;
      if (attempt === maxRetries) {
        throw err;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
  }
  throw lastError instanceof Error ? lastError : new Error('Request failed after retries');
}
