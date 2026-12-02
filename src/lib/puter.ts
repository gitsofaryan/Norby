/**
 * Puter SDK loading, on demand.
 *
 * The SDK is ~172 KB gzipped — about 40% of the app's first-load JavaScript —
 * and it is only needed to restore an existing session or to sign in. Loading
 * it eagerly put it on the critical path of every route, so it is now fetched
 * only when one of those two things is actually about to happen.
 */
const PUTER_SRC = "https://js.puter.com/v2/";

/** Where Puter keeps its session token in the browser. */
export const PUTER_TOKEN_KEYS = ["puter.auth.token", "puter.auth.token.v2"];

let pending: Promise<any> | null = null;

/** Starts the download (once) and resolves with the SDK, or null on failure. */
export function loadPuter(): Promise<any> {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (window.puter) return Promise.resolve(window.puter);
  if (pending) return pending;

  pending = new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = PUTER_SRC;
    script.async = true;
    script.addEventListener("load", () => resolve(window.puter ?? null), { once: true });
    script.addEventListener("error", () => resolve(null), { once: true });
    document.head.appendChild(script);
  });

  return pending;
}

/**
 * Reads the Puter session token so it can be presented to `/api/ws-ticket`.
 * The token stays in this browser; it is only ever sent to our own origin.
 */
export function getPuterSessionToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    for (const key of PUTER_TOKEN_KEYS) {
      const value = localStorage.getItem(key);
      if (value) return value;
    }
    const match = document.cookie.match(
      /(?:^|;\s*)puter\.auth\.token(?:\.v2)?=([^;]+)/,
    );
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Asks the Puter SDK to refresh the stored session, then re-reads the token.
 * Returns null for signed-out visitors (nothing to refresh) so a guest never
 * downloads the SDK just because a ticket was refused.
 */
export async function refreshPuterSession(): Promise<string | null> {
  if (!getPuterSessionToken()) return null;

  const api = await loadPuter();
  if (api) {
    try {
      await api.auth.getUser();
    } catch {
      // An unrecoverable session is handled by the caller stopping reconnects.
    }
  }

  return getPuterSessionToken();
}
