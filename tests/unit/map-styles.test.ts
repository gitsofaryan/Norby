import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MAP_STYLE,
  MAP_STYLES,
  MAP_STYLE_STORAGE_KEY,
  loadMapStyle,
  resolveMapStyle,
  saveMapStyle,
} from "../../src/lib/map-styles";

describe("map base layers", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("offers exactly three views", () => {
    expect(MAP_STYLES).toHaveLength(3);
    expect(MAP_STYLES.map((style) => style.id)).toEqual([
      "street",
      "terrain",
      "light",
    ]);
  });

  it("every layer is a usable https tile template with attribution", () => {
    for (const style of MAP_STYLES) {
      expect(style.url.startsWith("https://")).toBe(true);
      for (const placeholder of ["{z}", "{x}", "{y}"]) {
        expect(style.url).toContain(placeholder);
      }
      expect(style.attribution).toContain("OpenStreetMap");
      expect(style.maxZoom).toBeGreaterThanOrEqual(17);
      expect(style.label.length).toBeGreaterThan(0);
    }
  });

  it("falls back to Street for unknown or missing ids", () => {
    expect(resolveMapStyle(undefined).id).toBe("street");
    expect(resolveMapStyle(null).id).toBe("street");
    expect(resolveMapStyle("satellite")).toEqual(DEFAULT_MAP_STYLE);
  });

  it("persists the chosen view and restores it", () => {
    saveMapStyle("terrain");
    expect(localStorage.getItem(MAP_STYLE_STORAGE_KEY)).toBe("terrain");
    expect(loadMapStyle().id).toBe("terrain");

    saveMapStyle("light");
    expect(loadMapStyle().id).toBe("light");
  });

  it("survives storage being unavailable", () => {
    const storage = window.localStorage as any;
    const originalSetItem = storage.setItem;
    const originalGetItem = storage.getItem;

    storage.setItem = () => {
      throw new Error("quota");
    };
    storage.getItem = () => {
      throw new Error("blocked");
    };

    try {
      expect(() => saveMapStyle("terrain")).not.toThrow();
      expect(loadMapStyle()).toEqual(DEFAULT_MAP_STYLE);
    } finally {
      storage.setItem = originalSetItem;
      storage.getItem = originalGetItem;
    }
  });
});
