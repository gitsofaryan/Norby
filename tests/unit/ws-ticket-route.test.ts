// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "../../src/app/api/ws-ticket/route";
import { verifyWsTicket } from "../../src/lib/ws-auth";

const VALID_TOKEN = "puter-session-token-value";
const VERIFIED_ID = "uuid-123";
const VERIFIED_NAME = "aria";

function whoami(body: unknown, status = 200) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  );
}

function ticketRequest(options: {
  userId?: unknown;
  username?: string;
  token?: string;
  origin?: string;
} = {}) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    origin: options.origin ?? "https://norbee.vercel.app",
  };
  if (options.token) headers.authorization = `Bearer ${options.token}`;

  return new Request("https://norbee.vercel.app/api/ws-ticket", {
    method: "POST",
    headers,
    body: JSON.stringify({
      userId: options.userId,
      username: options.username,
    }),
  });
}

async function bodyOf(response: Response) {
  return (await response.json()) as Record<string, any>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/ws-ticket", () => {
  it("issues a ticket bound to a verified session", async () => {
    vi.stubGlobal(
      "fetch",
      whoami({ uuid: VERIFIED_ID, username: VERIFIED_NAME }),
    );

    const response = await POST(
      ticketRequest({ token: VALID_TOKEN, userId: VERIFIED_ID }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const { ticket } = await bodyOf(response);
    const verified = verifyWsTicket(ticket);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.payload.sub).toBe(VERIFIED_ID);
    // The display name is the verified one, never a body value.
    expect(verified.payload.name).toBe(VERIFIED_NAME);
  });

  it("accepts a verified username as the claimed user id", async () => {
    vi.stubGlobal("fetch", whoami({ uuid: VERIFIED_ID, username: "aria" }));

    const response = await POST(
      ticketRequest({ token: VALID_TOKEN, userId: "aria" }),
    );

    expect(response.status).toBe(200);
  });

  it("refuses a ticket for a user the session does not own", async () => {
    vi.stubGlobal(
      "fetch",
      whoami({ uuid: VERIFIED_ID, username: VERIFIED_NAME }),
    );

    const response = await POST(
      ticketRequest({
        token: VALID_TOKEN,
        userId: "someone-else",
        username: "someone-else",
      }),
    );

    expect(response.status).toBe(403);
    expect(await bodyOf(response)).not.toHaveProperty("ticket");
  });

  it("returns 401 when Puter rejects the session", async () => {
    vi.stubGlobal(
      "fetch",
      whoami({ error: "Authentication failed" }, 401),
    );

    const response = await POST(
      ticketRequest({ token: "expired-token", userId: VERIFIED_ID }),
    );

    expect(response.status).toBe(401);
    expect(await bodyOf(response)).not.toHaveProperty("ticket");
  });

  it("returns 503 (not a ticket) when session verification is unavailable", async () => {
    vi.stubGlobal("fetch", whoami({ error: "boom" }, 500));

    const response = await POST(
      ticketRequest({ token: VALID_TOKEN, userId: VERIFIED_ID }),
    );

    expect(response.status).toBe(503);
    expect(await bodyOf(response)).not.toHaveProperty("ticket");
  });

  it("will not mint a ticket for a registered id without a session", async () => {
    const fetchMock = whoami({ uuid: VERIFIED_ID, username: VERIFIED_NAME });
    vi.stubGlobal("fetch", fetchMock);

    const response = await POST(ticketRequest({ userId: "victim-user" }));

    expect(response.status).toBe(401);
    expect(await bodyOf(response)).not.toHaveProperty("ticket");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still lets signed-out guests get a guest-scoped ticket", async () => {
    const response = await POST(
      ticketRequest({ userId: "anon_ab12cd34", username: "SwiftGhost_123" }),
    );

    expect(response.status).toBe(200);
    const { ticket } = await bodyOf(response);
    const verified = verifyWsTicket(ticket);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.payload.sub).toBe("anon_ab12cd34");
  });

  it("rejects cross-origin ticket requests", async () => {
    const response = await POST(
      ticketRequest({
        userId: "anon_ab12cd34",
        origin: "https://evil.example",
      }),
    );

    expect(response.status).toBe(403);
  });

  it("fails closed when the signing secret is missing in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NORBY_AUTH_SECRET", "");

    const response = await POST(ticketRequest({ userId: "anon_ab12cd34" }));

    expect(response.status).toBe(503);
    expect(await bodyOf(response)).not.toHaveProperty("ticket");
  });
});
