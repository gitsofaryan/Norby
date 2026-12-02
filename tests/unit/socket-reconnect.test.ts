import { describe, expect, it } from "vitest";
import {
  MAX_AUTH_RETRIES,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  backoffDelay,
  shouldRetryAfterAuthFailure,
} from "../../src/lib/socket-reconnect";

describe("socket reconnection policy", () => {
  it("backs off exponentially and never exceeds the cap", () => {
    expect(backoffDelay(0, () => 0.5)).toBe(RECONNECT_BASE_MS);
    expect(backoffDelay(1, () => 0.5)).toBe(2_000);
    expect(backoffDelay(2, () => 0.5)).toBe(4_000);
    expect(backoffDelay(3, () => 0.5)).toBe(8_000);
    for (const attempt of [4, 5, 20, 99]) {
      expect(backoffDelay(attempt, () => 0.5)).toBe(RECONNECT_MAX_MS);
    }
  });

  it("adds jitter without going below the base delay", () => {
    for (const random of [0, 0.25, 0.75, 0.999]) {
      const delay = backoffDelay(2, () => random);
      expect(delay).toBeGreaterThanOrEqual(RECONNECT_BASE_MS);
      // ±20% of the 4s step.
      expect(delay).toBeGreaterThanOrEqual(3_200);
      expect(delay).toBeLessThanOrEqual(4_800);
    }
  });

  it("stops retrying once the auth budget is spent", () => {
    expect(shouldRetryAfterAuthFailure(0)).toBe(true);
    expect(shouldRetryAfterAuthFailure(MAX_AUTH_RETRIES - 1)).toBe(true);
    expect(shouldRetryAfterAuthFailure(MAX_AUTH_RETRIES)).toBe(false);
    expect(shouldRetryAfterAuthFailure(MAX_AUTH_RETRIES + 5)).toBe(false);
  });
});
