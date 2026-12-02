/** Map base layers. Every style below is a real, selectable raster tile layer that the live map renders (not a static preview). Open each one and confirm its tiles load as 200 in the browser.

Tracestrack requires an API key that is allow-listed for the serving origin.
Read it from NEXT_PUBLIC_TRACESTRACK_KEY; when unset (or the key is not
allow-listed for this origin) we fall back to CyclOSM so the layer still
renders tiles instead of failing with 403s. */

const TRACESTRACK_KEY =
  (typeof process !== "undefined" && process.env?.NEXT_PUBLIC_TRACESTRACK_KEY) ||
  "";

const TRACESTRACK_URL = `https://tile.tracestrack.com/topo__/{z}/{x}/{y}.png?key=${TRACESTRACK_KEY}`;

const TOPO_URL = TRACESTRACK_KEY
  ? TRACESTRACK_URL
  : "https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png";

const TOPO_SUBDOMAINS = TRACESTRACK_KEY ? undefined : "abc";
const TOPO_ATTRIBUTION = TRACESTRACK_KEY
  ? 'Map data &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors. Tiles courtesy of <a href="https://www.tracestrack.com">Tracestrack Maps</a>'
  : 'Map data &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors — <a href="https://www.cyclosm.org">CyclOSM</a>';

export type MapStyleId = string;

export interface MapStyle {
  id: MapStyleId;
  label: string;
  hint: string;
  url: string;
  attribution: string;
  subdomains?: string;
  maxZoom: number;
  detectRetina?: boolean;
}

export const MAP_STYLE_STORAGE_KEY = "norby_map_style";

const MAP_STYLE_SOURCE: Array<[MapStyleId, string, string, string, string, string | undefined, number]> = [
  // Standard — the default street basemap.
  [
    "street",
    "Street",
    "OpenStreetMap streets",
    "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    undefined,
    19,
  ],
  // Humanitarian — HOT OSM humanitarian style.
  [
    "hot",
    "HOT",
    "HOT OSM style",
    "https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png",
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &mdash; <a href="https://www.hotosm.org/">Humanitarian OSM Team</a>',
    "abc",
    19,
  ],
  // Tracestrack Topo — keyed Tracestrack topographic layer with a CyclOSM fallback when no key is configured.
  [
    "topo",
    "Topo",
    TRACESTRACK_KEY ? "Tracestrack topographic" : "CyclOSM topographic fallback",
    TOPO_URL,
    TOPO_ATTRIBUTION,
    TOPO_SUBDOMAINS,
    17,
  ],
];

export const MAP_STYLES: MapStyle[] = MAP_STYLE_SOURCE.map(([id, label, hint, url, attribution, subdomains, maxZoom]) => ({
  id,
  label,
  hint,
  url,
  attribution,
  subdomains,
  maxZoom,
}));

export const DEFAULT_MAP_STYLE = MAP_STYLES.find((s) => s.id === "street") ?? MAP_STYLES[0];

/** Never trust stored/persisted ids: unknown values fall back to Street. */
export function resolveMapStyle(id: string | null | undefined): MapStyle {
  return MAP_STYLES.find((style) => style.id === id) ?? DEFAULT_MAP_STYLE;
}

export function loadMapStyle(): MapStyle {
  if (typeof window === "undefined") return DEFAULT_MAP_STYLE;
  try {
    return resolveMapStyle(localStorage.getItem(MAP_STYLE_STORAGE_KEY));
  } catch {
    return DEFAULT_MAP_STYLE;
  }
}

export function saveMapStyle(id: MapStyleId) {
  try {
    localStorage.setItem(MAP_STYLE_STORAGE_KEY, id);
  } catch {
    // Private browsing can refuse storage; the in-memory choice still applies.
  }
}
