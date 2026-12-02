/**
 * Geo cells for location fan-out.
 *
 * A geohash grid is enough here: no dependency, stable string keys, and every
 * user maps to exactly one cell. The server keeps a cell → sockets index so a
 * location update only has to touch the cells that can contain recipients,
 * instead of every connected socket.
 *
 * Precision 4 is ~39 km × 19.6 km at the equator. Together with
 * `LOCATION_FANOUT_RADIUS_KM` and the neighbour walk in `coveringCells`, that
 * covers the widest radar range the app exposes (50 km) with a handful of
 * cells per relay.
 */

const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

/** Cell size used for the fan-out index (~39 km x 19.6 km at the equator). */
export const GEOHASH_PRECISION = 4;

/**
 * The single tunable for location fan-out: no socket further than this from
 * the sender is relayed a live update. It must stay >= the largest selectable
 * radar range (50 km) so nobody who can render another user stops receiving
 * their movement.
 */
export const LOCATION_FANOUT_RADIUS_KM = 50;

export type CellBounds = {
  latMin: number;
  latMax: number;
  lngMin: number;
  lngMax: number;
};

export function geohashEncode(
  lat: number,
  lng: number,
  precision: number = GEOHASH_PRECISION,
): string {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let hash = "";
  let bits = 0;
  let bitIndex = 0;
  let evenBit = true;

  while (hash.length < precision) {
    if (evenBit) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        bits = (bits << 1) | 1;
        lngMin = mid;
      } else {
        bits = bits << 1;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        bits = (bits << 1) | 1;
        latMin = mid;
      } else {
        bits = bits << 1;
        latMax = mid;
      }
    }
    evenBit = !evenBit;
    if (++bitIndex === 5) {
      hash += BASE32[bits];
      bitIndex = 0;
      bits = 0;
    }
  }

  return hash;
}

export function geohashBounds(hash: string): CellBounds {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let evenBit = true;

  for (const char of hash) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error(`Invalid geohash character: ${char}`);
    for (let mask = 16; mask > 0; mask >>= 1) {
      const set = (index & mask) !== 0;
      if (evenBit) {
        const mid = (lngMin + lngMax) / 2;
        if (set) lngMin = mid;
        else lngMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (set) latMin = mid;
        else latMax = mid;
      }
      evenBit = !evenBit;
    }
  }

  return { latMin, latMax, lngMin, lngMax };
}

export function cellFor(
  lat: number,
  lng: number,
  precision: number = GEOHASH_PRECISION,
): string {
  return geohashEncode(lat, lng, precision);
}

function wrapLng(lng: number): number {
  let value = lng;
  while (value < -180) value += 360;
  while (value >= 180) value -= 360;
  return value;
}

function clampLat(lat: number): number {
  return Math.max(-89.999999, Math.min(89.999999, lat));
}

const coveringCache = new Map<string, string[]>();
const COVERING_CACHE_LIMIT = 4096;

/**
 * Every cell that can hold a point within `radiusKm` of the cell containing
 * (lat, lng). Computed from the cell's own bounds plus the radius, so the
 * result is valid for any position inside that cell and can be cached.
 */
export function coveringCells(
  lat: number,
  lng: number,
  radiusKm: number = LOCATION_FANOUT_RADIUS_KM,
  precision: number = GEOHASH_PRECISION,
): string[] {
  const cell = cellFor(lat, lng, precision);
  const cacheKey = `${precision}:${radiusKm}:${cell}`;
  const cached = coveringCache.get(cacheKey);
  if (cached) return cached;

  const bounds = geohashBounds(cell);
  const latStep = bounds.latMax - bounds.latMin;
  const lngStep = bounds.lngMax - bounds.lngMin;
  const dLat = radiusKm / 111.32;
  const cosLat = Math.max(0.05, Math.cos((clampLat(lat) * Math.PI) / 180));
  const dLng = radiusKm / (111.32 * cosLat);

  const latFrom = Math.max(-90, bounds.latMin - dLat);
  const latTo = Math.min(90, bounds.latMax + dLat);
  const lngFrom = bounds.lngMin - dLng;
  const lngTo = bounds.lngMax + dLng;

  const latSteps = Math.max(1, Math.ceil((latTo - latFrom) / latStep));
  const lngSteps = Math.max(1, Math.ceil((lngTo - lngFrom) / lngStep));

  const cells = new Set<string>();
  for (let i = 0; i <= latSteps; i += 1) {
    const sampleLat = clampLat(latFrom + i * latStep);
    for (let j = 0; j <= lngSteps; j += 1) {
      cells.add(geohashEncode(sampleLat, wrapLng(lngFrom + j * lngStep), precision));
    }
  }

  const result = [...cells];
  if (coveringCache.size >= COVERING_CACHE_LIMIT) coveringCache.clear();
  coveringCache.set(cacheKey, result);
  return result;
}

export function isValidPosition(
  lat: unknown,
  lng: unknown,
): lat is number {
  return (
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat !== 0 &&
    lng !== 0 &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
  );
}
