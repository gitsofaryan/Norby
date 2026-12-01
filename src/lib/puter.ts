/**
 * Puter SDK loading, on demand.
 *
 * The SDK is ~172 KB gzipped — about 40% of the app's first-load JavaScript —
 * and it is only needed to restore an existing session or to sign in. Loading
 * it eagerly put it on the critical path of every route, so it is now fetched
 * only when one of those two things is actually about to happen.
 */
const PUTER_SRC = "https://js.puter.com/v2/";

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
