// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { verifyPuterSession } from "../../src/lib/puter-session";

const VALID_TOKEN = "puter-session-token-value";

function respondWith(status: number, body?: unknown) {
  return vi.fn(async () => {
    return new Response(body === undefined ? "" : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  });
}

describe("Puter session verification", () => {
  it("derives the identity from a valid whoami response", async () => {
    const fetchImpl = respondWith(200, {
      uuid: "uuid-123",
      username: "aria",
      email: "aria@example.com",
    });

    const result = await verifyPuterSession(VALID_TOKEN, { fetchImpl });

    expect(result).toEqual({
      ok: true,
      userId: "uuid-123",
      username: "aria",
      identities: ["uuid-123", "aria"],
    });
    // The session token goes to Puter only, in the authorization header.
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.puter.com/whoami");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${VALID_TOKEN}`,
    );
  });

  it("accepts the nested user shape and falls back to a numeric id", async () => {
    const fetchImpl = respondWith(200, {
      user: { id: "42", username: "bee" },
    });

    const result = await verifyPuterSession(VALID_TOKEN, { fetchImpl });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.userId).toBe("42");
    expect(result.identities).toEqual(["42", "bee"]);
  });

  it("never returns the token itself as an identity", async () => {
    const fetchImpl = respondWith(200, { uuid: "uuid-123", username: "aria" });
    const result = await verifyPuterSession(VALID_TOKEN, { fetchImpl });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.stringify(result)).not.toContain(VALID_TOKEN);
  });

  it("rejects a session Puter says is invalid", async () => {
    const fetchImpl = respondWith(401, { error: "Authentication failed" });
    await expect(verifyPuterSession(VALID_TOKEN, { fetchImpl })).resolves.toEqual(
      { ok: false, reason: "invalid" },
    );
  });

  it("treats an outage as unavailable, not as a valid session", async () => {
    await expect(
      verifyPuterSession(VALID_TOKEN, { fetchImpl: respondWith(500) }),
    ).resolves.toEqual({ ok: false, reason: "unavailable" });

    const offline = vi.fn(async () => {
      throw new Error("network down");
    });
    await expect(
      verifyPuterSession(VALID_TOKEN, { fetchImpl: offline }),
    ).resolves.toEqual({ ok: false, reason: "unavailable" });
  });

  it("refuses a 200 that carries no identity", async () => {
    await expect(
      verifyPuterSession(VALID_TOKEN, { fetchImpl: respondWith(200, {}) }),
    ).resolves.toEqual({ ok: false, reason: "unavailable" });
  });

  it("refuses empty and oversized tokens without calling Puter", async () => {
    const fetchImpl = respondWith(200, { uuid: "uuid-123" });

    await expect(verifyPuterSession("", { fetchImpl })).resolves.toEqual({
      ok: false,
      reason: "invalid",
    });
    await expect(
      verifyPuterSession("x".repeat(5000), { fetchImpl }),
    ).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
