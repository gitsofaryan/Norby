/**
 * Pure geo / privacy helpers shared by the WebSocket server.
 *
 * Everything here is side-effect free so it can be unit tested without booting
 * the server (which opens sockets, Redis clients and metrics collectors).
 */

export const MIN_RADAR_KM = 10;
export const MAX_RADAR_KM = 50;
export const DEFAULT_RADAR_KM = 15;

/**
 * Server-side location masking grid. 0.0045° of latitude is ~500 m, so every
 * coordinate the server stores or sends is snapped to a stable ~500 m cell
 * centre. Rounding (rather than truncating) keeps the pin near the real point
 * while making the exact house/apartment coordinate unrecoverable.
 */
export const PRIVACY_GRID_DEGREES = 0.0045;

export function snapToPrivacyCell(
  lat: number,
  lng: number,
): { lat: number; lng: number } {
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    (lat === 0 && lng === 0)
  ) {
    return { lat, lng };
  }

  const snap = (value: number) =>
    Math.round(value / PRIVACY_GRID_DEGREES) * PRIVACY_GRID_DEGREES;

  return { lat: snap(lat), lng: snap(lng) };
}

/**
 * A pair of points further apart than this can never share a radar view,
 * because no supported radar range exceeds 50 km. One degree of latitude is
 * ~111 km, so this cheap bounding-box check is always safe as a prefilter.
 */
const MAX_RANGE_PREFILTER_DEGREES = 1;

export function clampRange(km?: number | null): number {
  const value = typeof km === "number" && Number.isFinite(km) ? km : DEFAULT_RADAR_KM;
  return Math.max(MIN_RADAR_KM, Math.min(MAX_RADAR_KM, value));
}

/** Great-circle distance between two points, in kilometres. */
export function haversineKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lon2)
  ) {
    return Number.NaN;
  }

  const R = 6371; // Earth radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Range test with a cheap bounding-box prefilter. The prefilter must never
 * exclude a pair that is genuinely inside `rangeKm` — a previous `0.35`
 * degree cutoff made every user between ~39 km and the 50 km maximum invisible.
 */
export function withinKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  rangeKm: number,
): boolean {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lon2)
  ) {
    return false;
  }
  if (
    Math.abs(lat1 - lat2) > MAX_RANGE_PREFILTER_DEGREES ||
    Math.abs(lon1 - lon2) > MAX_RANGE_PREFILTER_DEGREES
  ) {
    return false;
  }
  const distance = haversineKm(lat1, lon1, lat2, lon2);
  return Number.isFinite(distance) && distance <= rangeKm;
}

/**
 * Removes control characters (which can corrupt logs and terminals) while
 * keeping ordinary punctuation intact. HTML escaping is intentionally *not*
 * done here: every consumer renders this text through React/Markdown, which
 * escapes it, and entity-encoding here produced literal `&#x27;` / `&#x2F;`
 * inside chat bubbles and hotspot titles.
 */
export function sanitizeInput(
  input: string | undefined | null,
  maxLength = 500,
): string {
  if (!input) return "";
  return input
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .slice(0, maxLength);
}

export interface ViewerGeo {
  user_id: string;
  lat: number;
  lng: number;
  radarRange?: number;
  blockedUsers?: string[];
}

export interface VisibleUser {
  user_id: string;
  lat: number;
  lng: number;
  blockedUsers?: string[];
  isGhostMode?: boolean;
  radarRange?: number;
}

export interface VisibleJoinRequest {
  user_id: string;
  username: string;
  avatar_url: string;
  status: "pending" | "accepted" | "declined";
}

export interface VisibleHotspot {
  id: string;
  host_id: string;
  lat: number;
  lng: number;
  expires_at: number;
  requests: VisibleJoinRequest[];
  messages: unknown[];
}

function blockedEitherWay(
  a: { user_id: string; blockedUsers?: string[] },
  b: { user_id: string; blockedUsers?: string[] },
): boolean {
  return (
    (a.blockedUsers || []).includes(b.user_id) ||
    (b.blockedUsers || []).includes(a.user_id)
  );
}

/** Strips fields that must never be sent to other clients. */
export function toPublicUser<T extends VisibleUser>(user: T): Omit<T, "blockedUsers"> {
  const { blockedUsers: _blockedUsers, ...rest } = user;
  return rest;
}

/**
 * Users the viewer is allowed to see: not themselves, not ghost mode, with
 * valid coordinates, not blocked in either direction, and inside their radar.
 */
export function filterUsersForViewer<T extends VisibleUser>(
  users: T[],
  viewer: ViewerGeo,
): T[] {
  const range = clampRange(viewer.radarRange);
  return users.filter((user) => {
    if (!user || user.user_id === viewer.user_id) return false;
    if (user.isGhostMode) return false;
    if (
      !Number.isFinite(user.lat) ||
      !Number.isFinite(user.lng) ||
      (user.lat === 0 && user.lng === 0)
    ) {
      return false;
    }
    if (blockedEitherWay(viewer, user)) return false;
    return withinKm(viewer.lat, viewer.lng, user.lat, user.lng, range);
  });
}

/**
 * Hotspots visible to the viewer. Expired hotspots and hotspots hosted by a
 * blocked pair are hidden, and the viewer's radar range applies just like it
 * does for users.
 */
export function filterHotspotsForViewer<T extends VisibleHotspot>(
  hotspots: T[],
  viewer: ViewerGeo,
  options: {
    now?: number;
    /** Block lists of hotspot hosts, so a host who blocked the viewer is hidden. */
    hostBlockedUsers?: Map<string, string[]>;
  } = {},
): T[] {
  const now = options.now ?? Date.now();
  const range = clampRange(viewer.radarRange);
  return hotspots.filter((hotspot) => {
    if (!hotspot || hotspot.expires_at <= now) return false;
    if (
      blockedEitherWay(viewer, {
        user_id: hotspot.host_id,
        blockedUsers: options.hostBlockedUsers?.get(hotspot.host_id),
      })
    ) {
      return false;
    }
    if (
      !Number.isFinite(hotspot.lat) ||
      !Number.isFinite(hotspot.lng) ||
      (hotspot.lat === 0 && hotspot.lng === 0)
    ) {
      return false;
    }
    return withinKm(viewer.lat, viewer.lng, hotspot.lat, hotspot.lng, range);
  });
}

/**
 * Projects a hotspot for a specific viewer.
 *
 * Hotspots are private-by-default: only the host and accepted members receive
 * the chat log and the real roster. Everyone else gets the public card, with
 * the guest count preserved (anonymous placeholders) and their own request
 * entry so the UI can show pending / declined state.
 */
export function toPublicHotspot<T extends VisibleHotspot>(
  hotspot: T,
  viewerId: string,
): T {
  const isMember =
    hotspot.host_id === viewerId ||
    hotspot.requests.some(
      (request) =>
        request.user_id === viewerId && request.status === "accepted",
    );

  if (isMember) return hotspot;

  const anonymousAccepted: VisibleJoinRequest[] = hotspot.requests
    .filter((request) => request.status === "accepted")
    .map(() => ({
      user_id: "",
      username: "",
      avatar_url: "",
      status: "accepted" as const,
    }));

  const mine = hotspot.requests.filter(
    (request) => request.user_id === viewerId && request.status !== "accepted",
  );

  return {
    ...hotspot,
    messages: [],
    requests: [...anonymousAccepted, ...mine],
  } as T;
}
