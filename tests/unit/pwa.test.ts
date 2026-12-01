// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (relativePath: string) =>
  readFileSync(path.join(process.cwd(), relativePath), "utf8");

const manifest = JSON.parse(read("public/manifest.json")) as {
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  display_override: string[];
  lang: string;
  icons: { src: string; sizes: string; type: string; purpose?: string }[];
  shortcuts: { name: string; url: string }[];
  theme_color: string;
  background_color: string;
};

function pngSize(relativePath: string) {
  const buffer = readFileSync(path.join(process.cwd(), relativePath));
  const signature = buffer.subarray(0, 8);
  const isPng = signature.equals(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  return {
    isPng,
    // IHDR: width and height are the first two big-endian uint32s after the header.
    width: isPng ? buffer.readUInt32BE(16) : 0,
    height: isPng ? buffer.readUInt32BE(20) : 0,
  };
}

describe("PWA manifest", () => {
  it("declares an installable app with a standalone display", () => {
    expect(manifest.name).toBe("Norby");
    expect(manifest.short_name.length).toBeLessThanOrEqual(12);
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.display_override).toContain("standalone");
    expect(manifest.lang).toBe("en");
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it("ships 192, 512 and maskable icons whose files match their declared sizes", () => {
    const sizes = manifest.icons.map((icon) => icon.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    expect(manifest.icons.some((icon) => icon.purpose === "maskable")).toBe(true);

    for (const icon of manifest.icons) {
      const filePath = `public${icon.src}`;
      expect(existsSync(path.join(process.cwd(), filePath)), filePath).toBe(true);

      const [expectedWidth, expectedHeight] = icon.sizes.split("x").map(Number);
      const { isPng, width, height } = pngSize(filePath);

      expect(isPng, `${icon.src} is not a PNG`).toBe(true);
      // This is the regression that broke install: files declared 192/512 but
      // were actually one large unrelated image.
      expect({ width, height }, icon.src).toEqual({
        width: expectedWidth,
        height: expectedHeight,
      });
    }
  });

  it("exposes app shortcuts for the map and profile", () => {
    expect(manifest.shortcuts.map((shortcut) => shortcut.url)).toEqual([
      "/",
      "/profile",
    ]);
  });
});

describe("PWA offline support", () => {
  it("has a static offline fallback route", () => {
    const page = "src/app/offline/page.tsx";
    expect(existsSync(path.join(process.cwd(), page))).toBe(true);
    const source = read(page);
    expect(source).toContain("export default function OfflinePage");
  });

  it("configures the service worker to fall back to it", () => {
    const config = read("next.config.ts");
    expect(config).toContain('fallbacks: { document: "/offline" }');
  });

  it("caches map tiles, avatars and nearby places", () => {
    const config = read("next.config.ts");
    expect(config).toContain('cacheName: "osm-tiles"');
    expect(config).toContain('cacheName: "norby-avatars"');
    expect(config).toContain('cacheName: "norby-nearby"');
  });

  it("links the manifest and masks the viewport for standalone mode", () => {
    const layout = read("src/app/layout.tsx");
    expect(layout).toContain('manifest: "/manifest.json"');
    expect(layout).toContain('viewportFit: "cover"');
    expect(layout).toContain("icon-maskable-512.png");
  });
});
