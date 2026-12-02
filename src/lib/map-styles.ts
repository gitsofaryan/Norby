/**
 * Map base layers. Three views is enough to keep the switcher a glanceable
 * one-tap control: the standard OSM street map, a topographic map for parks and
 * hills, and a minimal light basemap that keeps markers readable in busy areas.
 */

export type MapStyleId = "street" | "terrain" | "light";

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

export const MAP_STYLES: MapStyle[] = [
  {
    id: "street",
    label: "Street",
    hint: "Standard OpenStreetMap",
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19,
  },
  {
    id: "terrain",
    label: "Terrain",
    hint: "Hills, parks and trails",
    url: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png",
    attribution:
      'Map data &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
    subdomains: "abc",
    maxZoom: 17,
  },
  {
    id: "light",
    label: "Minimal",
    hint: "Clean basemap, less noise",
    url: "https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png",
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, &copy; <a href="https://carto.com/attributions">CARTO</a>',
    subdomains: "abcd",
    maxZoom: 20,
  },
];

export const DEFAULT_MAP_STYLE = MAP_STYLES[0];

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
