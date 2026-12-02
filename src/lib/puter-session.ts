/**
 * Server-side verification of a Puter session token.
 *
 * The browser owns its Puter session; the socket server must never trust a
 * `userId` a browser simply claims. `/api/ws-ticket` presents the Puter token to
 * Puter's own `whoami` endpoint and only issues a ticket for the identity that
 * session actually belongs to.
 *
 * Only the derived identity is ever returned or logged. The token is passed
 * straight into the request header and is never stored.
 */

const WHOAMI_URL = "https://api.puter.com/whoami";
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TOKEN_LENGTH = 4096;

export type PuterSession =
  | {
      ok: true;
      /** Primary stable id (uuid, else numeric id, else username). */
      userId: string;
      username: string;
      /** Every id this session may legitimately claim as `userId`. */
      identities: string[];
    }
  | { ok: false; reason: "invalid" | "unavailable" };

type FetchImpl = (input: string, init: RequestInit) => Promise<Response>;

function timeoutSignal(ms: number): AbortSignal | undefined {
  try {
    return AbortSignal.timeout(ms);
  } catch {
    return undefined;
  }
}

function asId(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export async function verifyPuterSession(
  token: unknown,
  options: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<PuterSession> {
  if (
    typeof token !== "string" ||
    token.length < 10 ||
    token.length > MAX_TOKEN_LENGTH
  ) {
    return { ok: false, reason: "invalid" };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(WHOAMI_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      cache: "no-store",
      signal: timeoutSignal(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch {
    // Network failure, DNS, timeout: we cannot prove the session is invalid,
    // but we must not issue a ticket either.
    return { ok: false, reason: "unavailable" };
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, reason: "invalid" };
  }
  if (!response.ok) {
    return { ok: false, reason: "unavailable" };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, reason: "unavailable" };
  }

  const record = body as Record<string, unknown> | null;
  const user =
    record && typeof record.user === "object" && record.user !== null
      ? (record.user as Record<string, unknown>)
      : record;
  if (!user) return { ok: false, reason: "unavailable" };

  const aliases = [asId(user.uuid), asId(user.id), asId(user.username)].filter(
    (value): value is string => value !== null,
  );
  const identities = [...new Set(aliases)];
  if (identities.length === 0) {
    // A 200 without an identity means we cannot bind the socket safely.
    return { ok: false, reason: "unavailable" };
  }

  const userId = asId(user.uuid) ?? asId(user.id) ?? identities[0];
  const username = asId(user.username) ?? userId;

  return { ok: true, userId, username: username.slice(0, 64), identities };
}
