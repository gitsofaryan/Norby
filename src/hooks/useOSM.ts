import { useState, useEffect, useMemo, useRef } from "react";

export interface OSMPlace {
  id: number;
  lat: number;
  lon: number;
  tags: {
    name?: string;
    amenity?: string;
    leisure?: string;
    shop?: string;
    tourism?: string;
    [key: string]: string | undefined;
  };
}

export function useOSM(
  mapBounds: {
    _southWest: { lat: number; lng: number };
    _northEast: { lat: number; lng: number };
  } | null,
  zoom: number,
) {
  const [places, setPlaces] = useState<OSMPlace[]>([]);
  const cache = useRef<Map<string, OSMPlace[]>>(new Map());
  const abortControllerRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Key currently being fetched (debouncing or in flight). Cleared when that
  // request fails so the same area can be retried instead of staying empty.
  const pendingKeyRef = useRef<string | null>(null);

  // Bounds objects are recreated by Leaflet frequently, including while the
  // viewport is still. Only the rounded query bounds should drive a request.
  const queryKey = useMemo(() => {
    if (!mapBounds || zoom < 14) return null;

    const { _southWest: sw, _northEast: ne } = mapBounds;
    // The API rejects boxes larger than 0.1° per side, which a wide desktop
    // viewport easily exceeds at zoom 14. Clamp around the viewport centre.
    const MAX_SPAN = 0.08;
    const clampSpan = (lo: number, hi: number) => {
      if (hi - lo <= MAX_SPAN) return [lo, hi];
      const mid = (lo + hi) / 2;
      return [mid - MAX_SPAN / 2, mid + MAX_SPAN / 2];
    };
    const [south, north] = clampSpan(sw.lat, ne.lat);
    const [west, east] = clampSpan(sw.lng, ne.lng);

    // Round to a 0.01° grid (as integers, to avoid float noise in keys/URLs).
    const s = Math.floor(south * 100) / 100;
    const w = Math.floor(west * 100) / 100;
    const n = Math.ceil(north * 100) / 100;
    const e = Math.ceil(east * 100) / 100;
    return `${s.toFixed(2)},${w.toFixed(2)},${n.toFixed(2)},${e.toFixed(2)}`;
  }, [
    mapBounds?._southWest.lat,
    mapBounds?._southWest.lng,
    mapBounds?._northEast.lat,
    mapBounds?._northEast.lng,
    zoom,
  ]);

  // Clean up expired cache items from localStorage on mount
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const EXPIRE_TIME = 12 * 60 * 60 * 1000; // 12 hours
      const now = Date.now();
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith("norby_osm_cache_")) {
          const raw = localStorage.getItem(key);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (now - parsed.timestamp > EXPIRE_TIME) {
              keysToRemove.push(key);
            }
          }
        }
      }
      keysToRemove.forEach((key) => localStorage.removeItem(key));
      // Cap at 30 entries — evict oldest first
      const remaining: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith("norby_osm_cache_")) remaining.push(key);
      }
      if (remaining.length > 30) {
        const toEvict = remaining.slice(0, remaining.length - 30);
        toEvict.forEach((key) => localStorage.removeItem(key));
      }
      if (keysToRemove.length > 0) {
        console.log(
          `[norby-osm] Evicted ${keysToRemove.length} expired OSM cache entries.`,
        );
      }
    } catch (e) {
      // Ignore local storage quota or privacy sandbox issues
    }
  }, []);

  useEffect(() => {
    if (!queryKey) {
      if (zoom < 14) setPlaces([]);
      return;
    }

    const cacheKey = queryKey;
    const storageKey = `norby_osm_cache_${cacheKey}`;
    const [s, w, n, e] = cacheKey.split(",");

    // 1. In-memory fast cache check
    if (cache.current.has(cacheKey)) {
      setPlaces(cache.current.get(cacheKey)!);
      return;
    }

    // 2. Persistent localStorage cache check
    if (typeof window !== "undefined") {
      try {
        const raw = localStorage.getItem(storageKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          const EXPIRE_TIME = 12 * 60 * 60 * 1000; // 12 hours
          if (Date.now() - parsed.timestamp < EXPIRE_TIME) {
            cache.current.set(cacheKey, parsed.places);
            setPlaces(parsed.places);
            return;
          } else {
            localStorage.removeItem(storageKey);
          }
        }
      } catch (e) {}
    }

    // This key's request is already in flight; let it finish.
    if (pendingKeyRef.current === cacheKey && !debounceTimerRef.current) return;

    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    pendingKeyRef.current = cacheKey;

    // Debounce: wait 500ms after last bounds change before fetching
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const url = `/api/osm?s=${s}&w=${w}&n=${n}&e=${e}`;

      fetch(url, { signal: controller.signal })
        .then((res) => {
          if (!res.ok) throw new Error("Overpass API rate limit or error");
          return res.json();
        })
        .then((data) => {
          if (pendingKeyRef.current === cacheKey) pendingKeyRef.current = null;
          if (data && Array.isArray(data.elements)) {
            const namedPlaces = data.elements.filter(
              (el: OSMPlace) => el.tags && el.tags.name,
            ) as OSMPlace[];

            // Cache in memory
            cache.current.set(cacheKey, namedPlaces);

            // Cache in persistent localStorage
            if (typeof window !== "undefined") {
              try {
                localStorage.setItem(
                  storageKey,
                  JSON.stringify({
                    places: namedPlaces,
                    timestamp: Date.now(),
                  }),
                );
              } catch (e) {}
            }

            setPlaces(namedPlaces);
          }
        })
        .catch(() => {
          // Allow a retry for this area on the next viewport change or remount
          // (including after an abort) rather than leaving it blank.
          if (pendingKeyRef.current === cacheKey) pendingKeyRef.current = null;
        });
    }, 500);

    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
        if (pendingKeyRef.current === cacheKey) pendingKeyRef.current = null;
      }
    };
  }, [queryKey, zoom]);

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  return places;
}
