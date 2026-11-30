import { NextResponse } from "next/server";
import {
  isValidUserId,
  signWsTicket,
  WS_TICKET_TTL_SECONDS,
} from "@/lib/ws-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Issues a short-lived, single-use ticket for the WebSocket server.
 *
 * The socket still needs the ticket's `sub` to match every frame it sends, so a
 * connection can no longer switch identity mid-session. Verify the user against
 * a real server session here when the auth provider supports it.
 */
export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (origin) {
    try {
      if (host && new URL(origin).host !== host) {
        return NextResponse.json(
          { error: "Cross-origin ticket requests are not allowed." },
          { status: 403, headers: { "Cache-Control": "no-store" } },
        );
      }
    } catch {
      return NextResponse.json(
        { error: "Invalid origin." },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }
  }

  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    // Fall through to validation below.
  }

  const payload = (body ?? {}) as { userId?: unknown; username?: unknown };
  if (!isValidUserId(payload.userId)) {
    return NextResponse.json(
      { error: "A valid userId is required." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const username =
    typeof payload.username === "string" && payload.username.trim()
      ? payload.username.trim().slice(0, 64)
      : payload.userId;

  const ticket = signWsTicket({ sub: payload.userId, name: username });

  return NextResponse.json(
    { ticket, expiresIn: WS_TICKET_TTL_SECONDS },
    { headers: { "Cache-Control": "no-store" } },
  );
}
