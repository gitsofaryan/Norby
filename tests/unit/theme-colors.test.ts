// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getRouteColors, luminance } from "../../src/lib/theme-colors";

const read = (relativePath: string) =>
  readFileSync(path.join(process.cwd(), relativePath), "utf8");

const globalsCss = read("src/app/globals.css");
const rootBlock = globalsCss.match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? "";
const darkBlock = globalsCss.match(/\.dark\s*\{([\s\S]*?)\}/)?.[1] ?? "";

const token = (block: string, name: string) =>
  block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{3,8})`))?.[1];

describe("theme tokens for markup Leaflet cannot style with classes", () => {
  it("defines every marker token for both themes with contrasting values", () => {
    const names = [
      "--marker-surface",
      "--marker-muted",
      "--marker-ink",
      "--marker-emoji-bg",
      "--marker-emoji-border",
      "--tooltip-surface",
      "--tooltip-ink",
      "--loader-ink",
    ];

    for (const name of names) {
      const light = token(rootBlock, name);
      const dark = token(darkBlock, name);
      expect(light, `${name} missing from :root`).toBeTruthy();
      expect(dark, `${name} missing from .dark`).toBeTruthy();
      expect(light, `${name} must differ between themes`).not.toBe(dark);
    }
  });

  it("actually makes the dark surface dark and the light surface light", () => {
    const lightSurface = token(rootBlock, "--marker-surface")!;
    const darkSurface = token(darkBlock, "--marker-surface")!;

    expect(luminance(lightSurface)).toBeGreaterThan(0.8);
    expect(luminance(darkSurface)).toBeLessThan(0.05);

    // Marker outlines invert too, otherwise dark markers have black-on-black edges.
    expect(luminance(token(rootBlock, "--marker-ink")!)).toBeLessThan(0.05);
    expect(luminance(token(darkBlock, "--marker-ink")!)).toBeGreaterThan(0.8);
  });
});

describe("no unconditional light colors on themed surfaces", () => {
  const markerSources = ["UserMarker", "HotspotMarker", "OSMMarker"].map((name) =>
    read(`src/components/Map/markers/${name}.tsx`),
  );

  it("marker HTML derives surfaces from tokens instead of white literals", () => {
    for (const source of markerSources) {
      expect(source).not.toMatch(
        /background(-color)?:\s*(#fff\b|#ffffff\b|white\b)/i,
      );
      expect(source).not.toMatch(/border[^;]*:\s*[^;]*#fff/i);
      expect(source).toMatch(/var\(--marker-/);
    }
  });

  it("route polylines come from the themed palette, not literals", () => {
    const liveMap = read("src/components/Map/LiveMap.tsx");
    expect(liveMap).toContain("getRouteColors(resolvedTheme)");
    expect(liveMap).not.toMatch(/color="#(000000|ffffff|f43f5e)"/i);
  });

  it("the route halo inverts for night tiles", () => {
    const light = getRouteColors("light");
    const dark = getRouteColors("dark");

    expect(dark.halo).not.toBe(light.halo);
    expect(luminance(dark.halo)).toBeGreaterThan(luminance(light.halo));
    expect(luminance(light.halo)).toBeLessThan(0.05);
  });

  it("the full-screen loader uses tokens instead of a white splash and black shapes", () => {
    const loader = read("src/components/SpeederLoader.tsx");
    expect(loader).not.toMatch(/#fdfdfd/i);
    expect(loader).not.toMatch(/#000\b/i);
    expect(loader).toContain("var(--loader-ink)");
    expect(loader).toContain("bg-background");
  });

  it("the avatar transparency checkerboard follows the theme", () => {
    const profile = read("src/app/profile/page.tsx");
    expect(profile).toContain("conic-gradient(var(--surface-raised)");
    expect(profile).not.toMatch(/conic-gradient\(#f4f4f5/i);
  });

  it("Leaflet's own tooltip chrome is themed", () => {
    expect(globalsCss).toMatch(/\.dark \.leaflet-tooltip\s*\{/);
    expect(globalsCss).toMatch(/\.dark \.leaflet-control-attribution\s*\{/);
    expect(globalsCss).toMatch(/\.dark \.leaflet-popup-content-wrapper\s*\{/);
  });
});
