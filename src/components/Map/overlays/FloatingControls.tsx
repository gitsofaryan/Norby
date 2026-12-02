"use client";

import { memo, useState } from "react";
import { useMapContext } from "../MapProvider";
import { useAuth } from "@/hooks/useAuth";
import { motion, AnimatePresence } from "@/components/ui/motion-lite";
import { Compass, Send, Bell, Mic, MicOff, Radio, Layers, Check } from "lucide-react";
import { MAP_STYLES, type MapStyleId } from "@/lib/map-styles";

interface FloatingControlsProps {
  mapStyleId: MapStyleId;
  onMapStyleChange: (id: MapStyleId) => void;
}

function FloatingControlsInner({ mapStyleId, onMapStyleChange }: FloatingControlsProps) {
  const [showMapStyles, setShowMapStyles] = useState(false);
  const { isSignedIn } = useAuth();
  const {
    location,
    requestLocation,
    filteredUsers,
    socketReady,
    showNotifDropdown,
    setShowNotifDropdown,
    notifications,
    setNotifications,
    refreshRadar,
    setShowIntentModal,
    isBroadcastingAudio,
    isSpaceHost,
    startBroadcast,
    endSpace,
    showSpaceDrawer,
    setShowSpaceDrawer,
  } = useMapContext();

  const handleRecenterClick = () => {
    if (typeof navigator !== "undefined" && navigator.vibrate) {
      navigator.vibrate(12);
    }
    if (location) {
      refreshRadar();
    } else {
      requestLocation();
    }
  };

  return (
    <>
      {/* Nearby count */}
      <div className="pointer-events-auto absolute top-[72px] left-4 z-[410]">
        <div
          aria-label={`${filteredUsers.length} people on the map`}
          title={`${filteredUsers.length} people on the map`}
          className="relative flex h-9 w-9 items-center justify-center rounded-full border border-zinc-200 bg-white/95 text-[11px] font-extrabold text-zinc-900 shadow-sm backdrop-blur-sm"
        >
          <span className={`absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full ${socketReady ? "bg-emerald-500" : "bg-amber-400"}`} />
          {filteredUsers.length}
        </div>
      </div>

      {/* Notifications Panel (Top Right) */}
      <div className="pointer-events-auto absolute top-[72px] right-4 z-[9500]">
        <button
          onClick={() => setShowNotifDropdown(!showNotifDropdown)}
          className="relative w-9 h-9 flex items-center justify-center bg-white/95 backdrop-blur-sm rounded-full border border-zinc-200 shadow-sm text-zinc-600 hover:text-zinc-900 transition-colors cursor-pointer"
        >
          <Bell size={18} />
          {notifications.some((n) => !n.read) && (
            <span className="absolute top-2 right-2 w-2 h-2 bg-rose-500 rounded-full border-2 border-white" />
          )}
        </button>

        <AnimatePresence>
          {showNotifDropdown && (
            <>
              <div className="fixed inset-0 z-[9501] bg-transparent cursor-default pointer-events-auto" onClick={() => setShowNotifDropdown(false)} />
              <motion.div
                initial={{ opacity: 0, y: 10, scale: 0.95 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 10, scale: 0.95 }}
                className="absolute right-0 mt-2 w-64 bg-white rounded-2xl border border-zinc-200 shadow-xl overflow-hidden z-[9502]"
              >
                <div className="px-4 py-3 border-b border-zinc-100 flex justify-between items-center">
                  <span className="text-xs font-bold text-zinc-900 uppercase tracking-tight">
                    Recent Activity
                  </span>
                  <button
                    onClick={() => setNotifications((prev) => prev.map((n) => ({ ...n, read: true })))}
                    className="text-[10px] text-zinc-400 font-bold hover:text-zinc-900 cursor-pointer"
                  >
                    Clear
                  </button>
                </div>
                <div className="max-h-60 overflow-y-auto py-1">
                  {notifications.length === 0 ? (
                    <div className="px-4 py-8 text-center">
                      <p className="text-[11px] font-medium text-zinc-400">No recent activity</p>
                    </div>
                  ) : (
                    notifications.map((n) => (
                      <div
                        key={n.id}
                        className="px-4 py-3 hover:bg-zinc-50 transition-colors border-b border-zinc-50 last:border-0"
                      >
                        <p className="text-[11px] font-medium text-zinc-800 leading-tight">
                          {n.text}
                        </p>
                        <p className="text-[9px] text-zinc-400 mt-1 uppercase font-bold tracking-tighter">
                          {new Date(n.time).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              </motion.div>
            </>
          )}
        </AnimatePresence>
      </div>

      {/* Live Mic Toggle & Space Drawer Control (Below Notifications) */}
      {isSignedIn && (
        <div className="pointer-events-auto absolute top-[120px] right-4 z-[410] flex flex-col gap-2">
          {/* Main Broadcast Toggle */}
          <button
            id="btn-mic"
            onClick={() => {
              if (isBroadcastingAudio && isSpaceHost) {
                endSpace();
                setShowSpaceDrawer(false);
              } else {
                startBroadcast(true);
                setShowSpaceDrawer(true);
              }
            }}
            className={`relative w-9 h-9 flex items-center justify-center rounded-full shadow-sm transition-colors cursor-pointer border ${isBroadcastingAudio && isSpaceHost
              ? "bg-rose-600 text-white border-rose-500 animate-pulse"
              : "bg-white/95 backdrop-blur-sm text-zinc-600 hover:text-zinc-900 border-zinc-200"
              }`}
            title={isBroadcastingAudio && isSpaceHost ? "Stop Broadcast" : "Start Broadcast"}
          >
            {isBroadcastingAudio && isSpaceHost ? (
              <Mic size={18} />
            ) : (
              <MicOff size={18} />
            )}
          </button>

          {/* Space Drawer Toggle Control - appears only when mic/broadcast is active */}
          <AnimatePresence>
            {isBroadcastingAudio && isSpaceHost && (
              <motion.button
                initial={{ opacity: 0, scale: 0.8, y: -10 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.8, y: -10 }}
                transition={{ duration: 0.15 }}
                onClick={() => {
                  setShowSpaceDrawer(!showSpaceDrawer);
                }}
                className={`w-9 h-9 flex items-center justify-center rounded-full shadow-sm transition-colors cursor-pointer border ${showSpaceDrawer
                  ? "bg-zinc-900 text-white border-zinc-800"
                  : "bg-white/95 backdrop-blur-sm text-zinc-600 hover:text-zinc-900 border-zinc-200"
                  }`}
                title={showSpaceDrawer ? "Hide Space Drawer" : "Show Space Drawer"}
              >
                <Radio size={16} className={showSpaceDrawer ? "animate-pulse" : ""} />
              </motion.button>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* Floating Action Controls (Bottom Right) */}
      <div className="pointer-events-auto absolute bottom-[calc(5.75rem+env(safe-area-inset-bottom))] right-4 z-[410] flex flex-col items-center gap-3 sm:right-5 sm:gap-4">
        {/* Map layer switcher */}
        <div className="relative">
          <button
            id="btn-map-layers"
            onClick={() => setShowMapStyles((open) => !open)}
            aria-label="Change map view"
            aria-expanded={showMapStyles}
            title="Map view"
            className="w-10 h-10 rounded-full bg-white/95 backdrop-blur-md border border-zinc-200 shadow-[0_4px_15px_rgba(0,0,0,0.1)] flex items-center justify-center text-zinc-500 hover:text-zinc-900 transition-colors active:scale-90 cursor-pointer"
          >
            <Layers size={18} strokeWidth={2.5} />
          </button>

          <AnimatePresence>
            {showMapStyles && (
              <>
                <div
                  className="fixed inset-0 z-[9501] bg-transparent cursor-default pointer-events-auto"
                  onClick={() => setShowMapStyles(false)}
                />
                <motion.div
                  initial={{ opacity: 0, y: 8, scale: 0.95 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 8, scale: 0.95 }}
                  transition={{ duration: 0.15 }}
                  className="absolute bottom-full right-0 mb-2 w-56 overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-xl z-[9502]"
                >
                  <p className="px-3.5 pt-3 pb-1.5 text-[9px] font-bold uppercase tracking-widest text-zinc-400">
                    Map view
                  </p>
                  {MAP_STYLES.map((style) => {
                    const active = style.id === mapStyleId;
                    return (
                      <button
                        key={style.id}
                        onClick={() => {
                          onMapStyleChange(style.id);
                          setShowMapStyles(false);
                        }}
                        aria-pressed={active}
                        className={`flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-zinc-50 ${active ? "bg-zinc-50" : ""}`}
                      >
                        <span className="min-w-0">
                          <span className="block text-[11px] font-bold text-zinc-900">
                            {style.label}
                          </span>
                          <span className="block text-[9px] font-medium text-zinc-400">
                            {style.hint}
                          </span>
                        </span>
                        {active && <Check size={13} className="shrink-0 text-zinc-500" />}
                      </button>
                    );
                  })}
                </motion.div>
              </>
            )}
          </AnimatePresence>
        </div>

        {/* Recenter/Compass */}
        <button
          id="btn-recenter"
          onClick={handleRecenterClick}
          className="w-12 h-12 rounded-full bg-white/95 backdrop-blur-md border border-zinc-200 shadow-[0_4px_15px_rgba(0,0,0,0.1)] flex items-center justify-center text-zinc-500 hover:text-zinc-900 transition-colors active:scale-90 cursor-pointer"
          title={location ? "Refresh Radar" : "Use my location"}
          aria-label={location ? "Refresh radar and location" : "Use my location"}
        >
          <Compass size={22} strokeWidth={2.5} />
        </button>

        {/* Post Intent FAB */}
        {isSignedIn && (
          <motion.button
            id="btn-post-intent"
            whileTap={{ scale: 0.88 }}
            onClick={() => setShowIntentModal(true)}
            className="w-14 h-14 bg-zinc-900 text-white rounded-2xl flex items-center justify-center shadow-[0_4px_20px_rgba(0,0,0,0.2)] hover:bg-black transition-colors cursor-pointer"
          >
            <Send className="w-6 h-6" strokeWidth={2} />
          </motion.button>
        )}
      </div>
    </>
  );
}

export const FloatingControls = memo(FloatingControlsInner);
