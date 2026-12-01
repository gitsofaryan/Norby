import type { Metadata } from "next";
import Link from "next/link";
import { WifiOff } from "lucide-react";

export const metadata: Metadata = {
  title: "Offline · Norby",
  robots: { index: false, follow: false },
};

/**
 * Served by the service worker when a navigation has no network and no cached
 * document. Kept static and dependency-light so it precaches cleanly.
 */
export default function OfflinePage() {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-5 bg-background px-8 text-center">
      <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-zinc-100">
        <WifiOff size={24} className="text-zinc-500" />
      </div>

      <div className="space-y-1.5">
        <h1 className="text-lg font-black tracking-tight text-zinc-900">
          You’re offline
        </h1>
        <p className="mx-auto max-w-[16rem] text-xs font-medium leading-relaxed text-zinc-500">
          Norby needs a connection to show who’s nearby. Your cached map is
          still here.
        </p>
      </div>

      <Link
        href="/"
        prefetch={false}
        className="rounded-2xl bg-zinc-900 px-5 py-3 text-xs font-bold text-white transition-colors hover:bg-black active:scale-95"
      >
        Try again
      </Link>
    </div>
  );
}
