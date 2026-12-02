/**
 * Socket reconnection policy, kept free of browser APIs so it can be tested
 * directly. Authentication failures are deliberately not retried on the normal
 * loop: a bad ticket will stay bad, so the client refreshes its session and asks
 * for a fresh ticket at most `MAX_AUTH_RETRIES` times before it gives up instead
 * of hammering the ticket endpoint and the socket server forever.
 */

export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 10_000;

/** Fresh-ticket attempts after an `auth_error` before the client stops. */
export const MAX_AUTH_RETRIES = 2;

/**
 * Exponential backoff with jitter, floored at the base delay. `random` is
 * injectable so the schedule is testable.
 */
export function backoffDelay(
  attempt: number,
  random: () => number = Math.random,
): number {
  const step = Math.max(0, Math.floor(attempt));
  const exponential = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** step);
  // ±20% so a restarted server does not get every client back at once.
  const jitter = (random() - 0.5) * 0.4 * exponential;
  return Math.max(RECONNECT_BASE_MS, Math.round(exponential + jitter));
}

/** Whether another fresh-ticket attempt is allowed after N auth failures. */
export function shouldRetryAfterAuthFailure(authFailures: number): boolean {
  return authFailures < MAX_AUTH_RETRIES;
}
