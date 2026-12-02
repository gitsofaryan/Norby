import { NextResponse } from "next/server";
import {
  AuthConfigurationError,
  isGuestUserId,
  signWsTicket,
  WS_TICKET_TTL_SECONDS,
} from "@/lib/ws-auth";
import { verifyPuterSession } from "@/lib/puter-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function reject(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/**
 * Browsers always send Origin on this POST; anything else (curl, a native
 * client) has to prove itself with a session token anyway.
 */
function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;

  const forwarded = request.headers.get("x-forwarded-host");
  const expectedHost =
    (forwarded ? forwarded.split(",")[0].trim() : "") ||
    request.headers.get("host") ||
    new URL(request.url).host;

  try {
    return new URL(origin).host === expectedHost;
  } catch {
    return false;
  }
}

/**
 * Issues a short-lived, single-use WebSocket ticket.
 *
 * Identity is never taken from the request body when a session is present:
 * the Puter token is verified against Puter's `whoami`, and the requested
 * `userId` must belong to that session. Signed-out visitors may only receive a
 * ticket for their `anon_*` guest id, so a ticket can never be minted for a
 * registered account without that account's session.
 */
export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return reject(403, "Cross-origin ticket requests are not allowed.");
  }

  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    // A body is optional; validation below decides what is required.
  }

  const payload = (body ?? {}) as { userId?: unknown; username?: unknown };
  const token = bearerToken(request.headers.get("authorization"));

  let sub: string;
  let name: string;

  if (token) {
    const session = await verifyPuterSession(token);
    if (!session.ok) {
      if (session.reason === "unavailable") {
        return reject(
          503,
          "Session verification is temporarily unavailable. Try again shortly.",
        );
      }
      return reject(401, "Your session has expired. Please sign in again.");
    }

    const requested = payload.userId;
    if (requested !== undefined && requested !== null) {
      if (
        typeof requested !== "string" ||
        !session.identities.includes(requested)
      ) {
        return reject(403, "This session does not belong to that user.");
      }
      sub = requested;
    } else {
      sub = session.userId;
    }
    // The display name comes from the verified profile, not the browser.
    name = session.username;
  } else {
    if (!isGuestUserId(payload.userId)) {
      return reject(
        401,
        "A verified session is required to connect as a registered user.",
      );
    }
    sub = payload.userId;
    name =
      typeof payload.username === "string" && payload.username.trim()
        ? payload.username.trim().slice(0, 64)
        : sub;
  }

  try {
    const ticket = signWsTicket({ sub, name });
    return NextResponse.json(
      { ticket, expiresIn: WS_TICKET_TTL_SECONDS },
      { headers: NO_STORE },
    );
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      // Fail closed: never sign with the public development secret in prod.
      return reject(503, "Server authentication is not configured.");
    }
    throw error;
  }
}
