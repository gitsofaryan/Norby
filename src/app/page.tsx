"use client";

import dynamic from "next/dynamic";
import { Loader2 } from "lucide-react";

const LiveMap = dynamic(() => import("@/components/Map/LiveMap"), {
  ssr: false,
  // Without a fallback the shell ships no contentful markup, so a throttled
  // phone shows a blank screen until the map chunk arrives and hydrates. The
  // spinner is server-rendered, so something meaningful paints immediately.
  loading: () => (
    <div className="flex h-full w-full items-center justify-center bg-background">
      <Loader2 className="h-6 w-6 animate-spin text-zinc-300" />
    </div>
  ),
});

export default function Home() {
  return (
    <div className="absolute inset-0">
      <LiveMap />
    </div>
  );
}
