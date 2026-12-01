"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { memo, useEffect, useState } from "react";
import { Compass, User, MessageSquare } from "lucide-react";
import { useMapContext, useSocialContext, useDMContext } from "@/components/Map/MapProvider";
import { useAuth } from "@/hooks/useAuth";
import { useIsLoading } from "@/hooks/useLoading";

function BottomNavInner() {
  const pathname = usePathname();
  const isLoading = useIsLoading();
  const { myUserId, isInteracting, selectedUser, selectedHotspot, filteredHotspots, showSpaceDrawer } = useMapContext();
  const { chatRequests } = useSocialContext();
  const { activeChatUser, unreadMessagesCount } = useDMContext();
  const { isSignedIn, user } = useAuth();

  // Slide/fade in on mount — the same entrance framer-motion provided, done
  // with a CSS transition so the nav does not pull the animation library into
  // every route's first load.
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  const pendingIncomingCount = chatRequests.filter(
    (r) => r.target_id === myUserId && r.status === "pending"
  ).length;

  const navItems = [
    { name: "Live", path: "/", icon: Compass },
    ...(isSignedIn === true && user !== null ? [{ name: "Chat", path: "/chat", icon: MessageSquare }] : []),
    { name: "Profile", path: "/profile", icon: User },
  ];

  if (isLoading) {
    return null;
  }

  const shouldHide =
    isInteracting ||
    (pathname?.startsWith("/chat") && activeChatUser !== null) ||
    selectedUser !== null ||
    selectedHotspot !== null ||
    showSpaceDrawer;

  if (shouldHide) {
    return null;
  }

  return (
    <div
      className="fixed bottom-[calc(0.75rem+env(safe-area-inset-bottom))] left-1/2 z-[999] w-[calc(100%-32px)] max-w-sm rounded-full border border-zinc-200 bg-white/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-lg shadow-[0_10px_30px_rgba(0,0,0,0.08)] transition-[opacity,transform] duration-200 ease-out"
      style={{
        transform: entered ? "translate(-50%, 0)" : "translate(-50%, 30px)",
        opacity: entered ? 1 : 0,
      }}
    >
      <nav className="flex items-center justify-evenly w-full h-14 px-3">
        {navItems.map((item) => {
          const isActive = pathname === item.path;
          const Icon = item.icon;

          return (
            <Link
              key={item.name}
              href={item.path}
              id={`nav-${item.name.toLowerCase()}`}
              className="relative flex flex-col items-center justify-center flex-1 h-full cursor-pointer"
            >
              <div className="relative flex flex-col items-center gap-0.5 py-1">
                {/* Active pill background */}
                {isActive && (
                  <div className="absolute -inset-y-1 -inset-x-5 rounded-full bg-zinc-100 transition-colors duration-200" />
                )}

                <div className="relative">
                  <Icon
                    size={18}
                    className={`relative z-10 transition-colors duration-200 ${isActive ? "text-zinc-900" : "text-zinc-400"
                      }`}
                    strokeWidth={isActive ? 2.5 : 1.8}
                  />

                  {/* Badge Indicators - Compact Stacked Layout */}
                  {item.name === "Chat" && (
                    <div className="absolute -top-2 -right-1 flex flex-col items-end gap-0.5 z-20 pointer-events-none select-none">
                      {unreadMessagesCount > 0 && (
                        <span key="dm" className="flex h-3.5 min-w-[14px] px-0.5 items-center justify-center rounded-full bg-emerald-500 text-[7px] font-extrabold text-white animate-bounce shadow-sm transition-transform">
                          {unreadMessagesCount}
                        </span>
                      )}
                      {pendingIncomingCount > 0 && (
                        <span key="req" className="flex h-3.5 min-w-[14px] px-0.5 items-center justify-center rounded-full bg-rose-500 text-[7px] font-extrabold text-white animate-pulse shadow-sm transition-transform">
                          {pendingIncomingCount}
                        </span>
                      )}
                      {filteredHotspots.length > 0 && (
                        <span key="hotspot" className="flex h-3.5 min-w-[14px] px-0.5 items-center justify-center rounded-full bg-amber-500 text-[7px] font-extrabold text-white shadow-sm transition-transform">
                          {filteredHotspots.length}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <span
                  className={`relative z-10 text-[8px] font-extrabold tracking-widest uppercase transition-colors duration-200 ${isActive ? "text-zinc-900" : "text-zinc-400"
                    }`}
                >
                  {item.name}
                </span>
              </div>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}

export default memo(BottomNavInner);
