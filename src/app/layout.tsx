import type { Metadata, Viewport } from "next";
import Script from "next/script";
import BottomNav from "@/components/BottomNav";
import { AuthProvider } from "@/hooks/useAuth";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { LoadingProvider } from "@/hooks/useLoading";
import { MapProvider } from "@/components/Map/MapProvider";
import { CallOverlay } from "@/components/Map/CallOverlay";
import { IncomingCallModal } from "@/components/Map/overlays/IncomingCallModal";
import { ActiveCallHUD } from "@/components/Map/overlays/ActiveCallHUD";
import { ThemeProvider, THEME_INIT_SCRIPT } from "@/components/providers/ThemeProvider";
import "./globals.css";

export const metadata: Metadata = {
  title: "Norby",
  description: "Alone and want to grab tea? ☕️ Drop a hotspot, broadcast your vibe, and connect with neighbors to meet up in real-time. Stop scrolling, start meeting.",
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Norby",
  },
  icons: {
    icon: [
      { url: "/icon-192x192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512x512.png", sizes: "512x512", type: "image/png" },
      { url: "/icon-maskable-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: "/apple-touch-icon.png",
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#09090b" },
  ],
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className="h-full antialiased"
      suppressHydrationWarning
    >
      <head>
        {/* Runs before first paint so dark mode never flashes white. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <link rel="preconnect" href="https://api.dicebear.com" crossOrigin="anonymous" />
        <link rel="preconnect" href="https://tile.openstreetmap.org" crossOrigin="anonymous" />
        <link rel="dns-prefetch" href="https://a.tile.openstreetmap.org" />
      </head>
      <body className="h-full bg-background text-foreground selection:bg-zinc-200 overflow-hidden" suppressHydrationWarning>
        <Script src="https://js.puter.com/v2/" strategy="afterInteractive" />
        {process.env.NODE_ENV === "production" && (
        <Script id="register-sw" strategy="afterInteractive">
          {`
            if ('serviceWorker' in navigator) {
              window.addEventListener('load', function() {
                navigator.serviceWorker.register('/sw.js').then(
                  function(registration) {
                    console.log('[norby] ServiceWorker registered with scope:', registration.scope);
                  },
                  function(err) {
                    console.error('[norby] ServiceWorker registration failed:', err);
                  }
                );
              });
            }
          `}
        </Script>
        )}
        <ThemeProvider>
        <AuthProvider>
          <ErrorBoundary>
            <LoadingProvider>
              <MapProvider>
                <main className="absolute inset-0 overflow-hidden">
                  {children}
                </main>
                <BottomNav />
                {/* Call UI lives outside the map page so calls ring and keep
                    their audio while the user is on chat/profile screens. */}
                <CallOverlay />
                <IncomingCallModal />
                <ActiveCallHUD />
              </MapProvider>
            </LoadingProvider>
          </ErrorBoundary>
        </AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
