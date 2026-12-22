import { useCallback, useEffect, useRef, useState } from "react";
import { fetchOSRMRoute, RouteData, TransportMode } from "@/lib/routing";
import { getDistanceKm } from "./useGeolocation";

/** Fetch the selected route, suppressing small changes in the origin. */
export function useRoute(
  location: { lat: number; lng: number } | null,
  addToast: (message: string, type: "default") => void,
) {
  const [activeRoute, setActiveRoute] = useState<RouteData | null>(null);
  const [activeRouteMode, setActiveRouteMode] = useState<TransportMode>("foot");
  const [routingTarget, setRoutingTarget] = useState<{ lat: number; lng: number; name: string } | null>(null);
  const [isLoadingRoute, setIsLoadingRoute] = useState(false);

  const clearActiveRoute = useCallback(() => {
    setActiveRoute(null);
    setRoutingTarget(null);
  }, []);

  const lastRoute = useRef<{
    lat: number;
    lng: number;
    targetLat: number;
    targetLng: number;
    mode: TransportMode;
  } | null>(null);
  const lat = location?.lat;
  const lng = location?.lng;
  const targetLat = routingTarget?.lat;
  const targetLng = routingTarget?.lng;

  useEffect(() => {
    if (lat == null || lng == null || targetLat == null || targetLng == null) {
      setActiveRoute(null);
      setIsLoadingRoute(false);
      lastRoute.current = null;
      return;
    }

    const previous = lastRoute.current;
    if (previous && previous.mode === activeRouteMode &&
        previous.targetLat === targetLat && previous.targetLng === targetLng) {
      if (getDistanceKm(lat, lng, previous.lat, previous.lng) < 0.05) {
        setIsLoadingRoute(false);
        return;
      }
    } else {
      // Never show an old path or ETA under a new destination or mode.
      lastRoute.current = null;
      setActiveRoute(null);
    }

    let active = true;
    setIsLoadingRoute(true);
    fetchOSRMRoute(lat, lng, targetLat, targetLng, activeRouteMode)
      .then((data) => {
        if (active) {
          setActiveRoute(data);
          lastRoute.current = { lat, lng, targetLat, targetLng, mode: activeRouteMode };
          setIsLoadingRoute(false);
        }
      })
      .catch((err) => {
        console.error("[norby] Route fetch failed:", err);
        if (active) {
          setIsLoadingRoute(false);
          addToast("Failed to calculate route", "default");
        }
      });

    return () => {
      active = false;
    };
  }, [lat, lng, targetLat, targetLng, activeRouteMode, addToast]);

  return { activeRoute, activeRouteMode, setActiveRouteMode, routingTarget, setRoutingTarget, isLoadingRoute, clearActiveRoute };
}
