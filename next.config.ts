import type { NextConfig } from "next";
import withPWAInit from "@ducanh2912/next-pwa";

const withPWA = withPWAInit({
  dest: "public",
  disable: process.env.NODE_ENV === "development",
  register: true,
  extendDefaultRuntimeCaching: true,
  // Serve a real page instead of the browser's error when a navigation has no
  // network and no cached document (precaches the route and wires the catch
  // handler through next-pwa's own fallback support).
  fallbacks: { document: "/offline" },
  workboxOptions: {
    runtimeCaching: [
      {
        urlPattern: ({ url }) =>
          url.hostname === "tile.openstreetmap.org" ||
          url.hostname.endsWith(".tile.openstreetmap.org"),
        handler: "StaleWhileRevalidate",
        options: {
          cacheName: "osm-tiles",
          expiration: {
            maxEntries: 1000,
            maxAgeSeconds: 30 * 24 * 60 * 60, // 30 days
          },
          cacheableResponse: {
            statuses: [0, 200],
          },
        },
      },
      {
        // Avatars are deterministic SVGs; caching them removes a round trip
        // from every marker on a repeat visit.
        urlPattern: ({ url }) => url.hostname === "api.dicebear.com",
        handler: "CacheFirst",
        options: {
          cacheName: "norby-avatars",
          expiration: {
            maxEntries: 300,
            maxAgeSeconds: 7 * 24 * 60 * 60,
          },
          cacheableResponse: {
            statuses: [0, 200],
          },
        },
      },
      {
        // Nearby places: fresh when online, usable for an hour when flaky.
        urlPattern: ({ url }) => url.pathname.startsWith("/api/osm"),
        handler: "NetworkFirst",
        options: {
          cacheName: "norby-nearby",
          networkTimeoutSeconds: 4,
          expiration: {
            maxEntries: 40,
            maxAgeSeconds: 60 * 60,
          },
          cacheableResponse: {
            statuses: [0, 200],
          },
        },
      },
    ],
  },
});

const nextConfig: NextConfig = {
  // This app's routes are TypeScript. Ignore generated JavaScript under
  // src/app/**/dist so it cannot be interpreted as additional routes.
  pageExtensions: ["ts", "tsx"],
  serverExternalPackages: ["ws"],
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value: "geolocation=(self)",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000",
          },
        ],
      },
    ];
  },
};

export default withPWA(nextConfig);
