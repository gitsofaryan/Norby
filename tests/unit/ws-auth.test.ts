// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthConfigurationError,
  isAuthConfigured,
  isGuestUserId,
  isValidUserId,
  signWsTicket,
  verifyWsTicket,
} from "../../src/lib/ws-auth";

afterEach(() => {
  vi.unstubAllEnvs();
});

const options = { secret: "test-secret" };

describe("WebSocket session tickets", () => {
  it("round-trips a signed ticket", () => {
    const token = signWsTicket({ sub: "user_123", name: "Aria" }, options);
    const result = verifyWsTicket(token, options);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.sub).toBe("user_123");
    expect(result.payload.name).toBe("Aria");
    expect(result.payload.jti).toBeTruthy();
  });

  it("rejects a tampered payload", () => {
    const token = signWsTicket({ sub: "user_123" }, options);
    const [, signaturePart] = token.split(".");
    const forgedBody = Buffer.from(
      JSON.stringify({ sub: "admin", name: "admin", iat: Date.now(), exp: Date.now() + 60_000, jti: "x" }),
    )
      .toString("base64url");

    const result = verifyWsTicket(`${forgedBody}.${signaturePart}`, options);
    expect(result).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects an expired ticket", () => {
    const now = Date.now();
    const token = signWsTicket({ sub: "user_123" }, { ...options, now, ttlSeconds: 1 });
    const result = verifyWsTicket(token, { ...options, now: now + 5_000 });
    expect(result).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects a ticket signed with a different secret", () => {
    const token = signWsTicket({ sub: "user_123" }, { secret: "attacker" });
    const result = verifyWsTicket(token, options);
    expect(result.ok).toBe(false);
  });

  it("rejects malformed input", () => {
    expect(verifyWsTicket("", options).ok).toBe(false);
    expect(verifyWsTicket("not-a-ticket", options).ok).toBe(false);
    expect(verifyWsTicket(null, options).ok).toBe(false);
  });

  it("validates user ids used to issue tickets", () => {
    expect(isValidUserId("anon_ab12cd34")).toBe(true);
    expect(isValidUserId("user-123")).toBe(true);
    expect(isValidUserId("ab")).toBe(false);
    expect(isValidUserId("")).toBe(false);
    expect(isValidUserId("bad id with spaces")).toBe(false);
    expect(isValidUserId({})).toBe(false);
  });

  it("only treats the app's anon ids as guest identities", () => {
    expect(isGuestUserId("anon_ab12cd34")).toBe(true);
    expect(isGuestUserId("anon_")).toBe(false);
    expect(isGuestUserId("anon_ab12")).toBe(false);
    expect(isGuestUserId("anon_AB12CD34")).toBe(false);
    expect(isGuestUserId("user_123")).toBe(false);
    expect(isGuestUserId("anon_ab12cd34;drop")).toBe(false);
    expect(isGuestUserId(null)).toBe(false);
  });

  it("fails closed in production without a configured secret", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NORBY_AUTH_SECRET", "");

    expect(isAuthConfigured()).toBe(false);
    // Never sign with the public development secret in production: a stale
    // config would otherwise be forgeable instead of visibly broken.
    expect(() => signWsTicket({ sub: "user_123" })).toThrow(
      AuthConfigurationError,
    );
    expect(verifyWsTicket("body.signature")).toEqual({
      ok: false,
      reason: "misconfigured",
    });
  });

  it("keeps the development fallback outside production", () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("NORBY_AUTH_SECRET", "");

    expect(isAuthConfigured()).toBe(false);
    const token = signWsTicket({ sub: "user_123" });
    expect(verifyWsTicket(token).ok).toBe(true);
  });
});
