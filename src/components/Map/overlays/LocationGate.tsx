"use client";

import { useState } from "react";
import { motion, AnimatePresence } from "@/components/ui/motion-lite";
import { MapPin, ShieldCheck, Loader2, ChevronRight, Navigation } from "lucide-react";
import { useMapContext } from "../MapProvider";
import type { GeolocationStatus } from "@/hooks/useGeolocation";

const FAILED_STATUSES: GeolocationStatus[] = ["denied", "insecure", "unavailable", "timeout"];

function hasLocationFailed(status: GeolocationStatus) {
  return FAILED_STATUSES.includes(status);
}

/**
 * First-run gate.
 *
 * The map used to open on the whole world with no explanation when location was
 * missing, denied or blocked by an insecure origin. This card explains the ask,
 * offers a retry, and gives a city fallback so the app is still usable.
 */
const CITIES = [
  { name: "Mumbai", lat: 19.076, lng: 72.8777 },
  { name: "Delhi", lat: 28.6139, lng: 77.209 },
  { name: "Bengaluru", lat: 12.9716, lng: 77.5946 },
  { name: "Pune", lat: 18.5204, lng: 73.8567 },
  { name: "Hyderabad", lat: 17.385, lng: 78.4867 },
  { name: "London", lat: 51.5072, lng: -0.1276 },
];

export function LocationGate() {
  const { location, locStatus, requestLocation, setManualLocation } = useMapContext();
  const [showCities, setShowCities] = useState(false);

  if (location) return null;

  // The browser/OS owns the permission prompt. Until that attempt has
  // actually failed there is nothing to explain, and an in-app card here would
  // sit on top of the native "Allow while using the app" dialog.
  if (!hasLocationFailed(locStatus)) return null;

  const denied = locStatus === "denied";
  const insecure = locStatus === "insecure";
  const requesting = locStatus === "requesting";
  const unavailable = locStatus === "unavailable" || locStatus === "timeout";

  const title = denied
    ? "Location is off"
    : insecure
      ? "Norby needs a secure connection"
      : requesting
        ? "Finding you…"
        : unavailable
          ? "We can’t get a GPS fix"
          : "See who’s around you";

  const body = denied
    ? "Turn location back on for this site in your browser settings, then try again."
    : insecure
      ? "Location only works over HTTPS (or on localhost). Open the secure address to continue."
      : requesting
        ? "Waiting for your device to share a location."
        : unavailable
          ? "Your device didn’t return a location. Try again, or browse a city instead."
          : "Norby shows people and plans near you. Your exact spot stays masked — others see an approximate area.";

  return (
    <AnimatePresence>
      <motion.div
        key="location-gate"
        initial={{ opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: 24 }}
        transition={{ type: "spring", stiffness: 320, damping: 32 }}
        className="pointer-events-auto fixed bottom-[calc(5.75rem+env(safe-area-inset-bottom))] left-3 right-3 z-[860] mx-auto max-w-sm rounded-3xl border border-zinc-200 bg-white p-5 shadow-[0_18px_50px_rgba(0,0,0,0.16)]"
        role="dialog"
        aria-labelledby="location-gate-title"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-amber-50 text-xl">
            {requesting ? <Loader2 className="h-5 w-5 animate-spin text-amber-600" /> : <MapPin className="h-5 w-5 text-amber-600" />}
          </div>
          <div className="min-w-0 flex-1">
            <h2 id="location-gate-title" className="text-sm font-black tracking-tight text-zinc-900">
              {title}
            </h2>
            <p className="mt-1 text-[11px] font-medium leading-relaxed text-zinc-500">{body}</p>
          </div>
        </div>

        <div className="mt-4 flex flex-col gap-2">
          {!requesting && (
            <button
              type="button"
              onClick={requestLocation}
              className="flex w-full items-center justify-center gap-2 rounded-2xl bg-zinc-900 py-3.5 text-xs font-bold text-white transition-colors hover:bg-black active:scale-[0.98]"
            >
              <Navigation size={14} />
              {denied || unavailable ? "Try again" : "Enable location"}
            </button>
          )}

          {!showCities ? (
            <button
              type="button"
              onClick={() => setShowCities(true)}
              className="flex w-full items-center justify-center gap-1 rounded-2xl border border-zinc-200 bg-white py-3 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50"
            >
              Browse a city instead
              <ChevronRight size={13} />
            </button>
          ) : (
            <div className="grid grid-cols-3 gap-1.5">
              {CITIES.map((city) => (
                <button
                  key={city.name}
                  type="button"
                  onClick={() => setManualLocation(city.lat, city.lng, city.name)}
                  className="rounded-xl border border-zinc-200 bg-white px-2 py-2 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-zinc-400 active:scale-95"
                >
                  {city.name}
                </button>
              ))}
            </div>
          )}
        </div>

        <p className="mt-3 flex items-center gap-1.5 text-[10px] font-medium text-zinc-400">
          <ShieldCheck size={11} className="text-emerald-600" />
          You can change masking and ghost mode in Profile.
        </p>
      </motion.div>
    </AnimatePresence>
  );
}
