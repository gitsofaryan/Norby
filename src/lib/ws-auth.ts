import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * WebSocket session tickets.
 *
 * The browser asks `POST /api/ws-ticket` for a ticket, then presents it as the
 * first frame on the socket. The socket server verifies the signature, binds
 * the connection to `payload.sub`, and rejects every frame that names another
 * user. Tickets are short-lived and single-use.
 *
 * Limitation: this binds a connection to an identity claim, but the claim is
 * still only as strong as the auth provider. Replacing `sub` with a value
 * derived from a verified server session (or the provider's ID token) is the
 * next step and needs no protocol change.
 */

const DEV_SECRET = "norby-insecure-dev-secret-set-NORBY_AUTH_SECRET";

/**
 * A short shared secret is brute-forceable, so it is treated the same as a
 * missing one. 32 characters is the shortest value that can carry 128 bits of
 * entropy when generated randomly (for example with `openssl rand -hex 32`).
 */
export const MIN_AUTH_SECRET_LENGTH = 32;

export const WS_TICKET_TTL_SECONDS = 120;

export type WsTicketPayload = {
  /** Stable user id this socket is allowed to act as. */
  sub: string;
  /** Display handle at issue time, used for logging only. */
  name: string;
  /** Issued at (ms). */
  iat: number;
  /** Expiry (ms). */
  exp: number;
  /** Unique id, enforced single-use by the server. */
  jti: string;
};

export type VerifyResult =
  | { ok: true; payload: WsTicketPayload }
  | {
      ok: false;
      reason: "malformed" | "bad_signature" | "expired" | "misconfigured";
    };

/**
 * Raised when a ticket would have to be signed without a real secret. The
 * ticket endpoint turns this into a 503 instead of signing with a value that is
 * published in this file: a public default key lets anyone forge a ticket for
 * any user, and it silently produces `bad_signature` when only one of the two
 * services has the secret set.
 */
export class AuthConfigurationError extends Error {
  constructor(
    message = `NORBY_AUTH_SECRET must be at least ${MIN_AUTH_SECRET_LENGTH} characters`,
  ) {
    super(message);
    this.name = "AuthConfigurationError";
  }
}

/** Whether tickets can be signed/verified with a real, sufficiently strong secret. */
export function isAuthConfigured(): boolean {
  const secret = process.env.NORBY_AUTH_SECRET;
  return typeof secret === "string" && secret.length >= MIN_AUTH_SECRET_LENGTH;
}

export function getAuthSecret(): string {
  const secret = process.env.NORBY_AUTH_SECRET;
  if (secret) {
    if (secret.length < MIN_AUTH_SECRET_LENGTH) {
      throw new AuthConfigurationError(
        `NORBY_AUTH_SECRET is too short; use at least ${MIN_AUTH_SECRET_LENGTH} characters`,
      );
    }
    return secret;
  }

  // Development and tests keep the documented fallback; production fails closed
  // so a missing/rotated secret shows up as a clear 503 on the web side and a
  // `misconfigured` rejection on the socket side, never as a silent mismatch.
  if (process.env.NODE_ENV === "production") {
    throw new AuthConfigurationError(
      `NORBY_AUTH_SECRET is not configured; set a random value of at least ${MIN_AUTH_SECRET_LENGTH} characters`,
    );
  }

  return DEV_SECRET;
}

/**
 * Startup assertion for the standalone socket server. Development keeps the
 * fallback so `npm run dev` works without extra setup, but a production process
 * must never start with a missing or weak signing key.
 */
export function assertAuthConfigured(): void {
  if (process.env.NODE_ENV !== "production") return;
  getAuthSecret();
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64url(input: string): Buffer {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(padded, "base64");
}

function signature(body: string, secret: string): string {
  return base64url(createHmac("sha256", secret).update(body).digest());
}

/** Anonymous ids and provider ids are both accepted; keep them URL/id safe. */
export function isValidUserId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 3 &&
    value.length <= 64 &&
    /^[A-Za-z0-9_.:@-]+$/.test(value)
  );
}

/**
 * Guest ids minted by the map for signed-out visitors (`anon_ab12cd34`). They
 * are the only identity a ticket may be issued for without a verified session,
 * so a ticket can never be minted for a registered account's id.
 */
export function isGuestUserId(value: unknown): value is string {
  return typeof value === "string" && /^anon_[a-z0-9]{6,32}$/.test(value);
}

export function signWsTicket(
  input: { sub: string; name?: string },
  options: { secret?: string; now?: number; ttlSeconds?: number } = {},
): string {
  const now = options.now ?? Date.now();
  const ttl = options.ttlSeconds ?? WS_TICKET_TTL_SECONDS;
  const payload: WsTicketPayload = {
    sub: input.sub,
    name: input.name || input.sub,
    iat: now,
    exp: now + ttl * 1000,
    jti: `${now.toString(36)}.${Math.random().toString(36).slice(2, 12)}`,
  };
  const body = base64url(JSON.stringify(payload));
  return `${body}.${signature(body, options.secret ?? getAuthSecret())}`;
}

export function verifyWsTicket(
  token: unknown,
  options: { secret?: string; now?: number } = {},
): VerifyResult {
  if (typeof token !== "string" || token.length > 4096) {
    return { ok: false, reason: "malformed" };
  }

  const [body, provided, extra] = token.split(".");
  if (!body || !provided || extra) {
    return { ok: false, reason: "malformed" };
  }

  let secret: string;
  try {
    secret = options.secret ?? getAuthSecret();
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return { ok: false, reason: "misconfigured" };
    }
    throw error;
  }

  const expected = signature(body, secret);
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (
    providedBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(providedBuffer, expectedBuffer)
  ) {
    return { ok: false, reason: "bad_signature" };
  }

  let payload: WsTicketPayload;
  try {
    payload = JSON.parse(fromBase64url(body).toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }

  if (
    !payload ||
    typeof payload.sub !== "string" ||
    typeof payload.exp !== "number" ||
    typeof payload.jti !== "string"
  ) {
    return { ok: false, reason: "malformed" };
  }

  if (payload.exp <= (options.now ?? Date.now())) {
    return { ok: false, reason: "expired" };
  }

  return { ok: true, payload };
}
