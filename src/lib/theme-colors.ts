/**
 * Colors that Leaflet needs as JavaScript values rather than CSS classes.
 *
 * Everything else reads the tokens in `globals.css`, which repaint on a theme
 * switch for free. SVG paths are the exception: react-leaflet passes `color` as
 * an attribute, so they are resolved here from the current theme.
 */

export type ThemeMode = "light" | "dark";

export type RouteColors = {
  /** Soft outline under the route so it reads on both light and night tiles. */
  halo: string;
  /** The route itself. */
  line: string;
  /** Dashed centre line. */
  dash: string;
};

const ROUTE_LINE = "#f43f5e";

const ROUTE_COLORS: Record<ThemeMode, RouteColors> = {
  light: { halo: "#000000", line: ROUTE_LINE, dash: "#ffffff" },
  dark: { halo: "#fafafa", line: ROUTE_LINE, dash: "#ffffff" },
};

export function getRouteColors(mode: ThemeMode): RouteColors {
  return ROUTE_COLORS[mode] ?? ROUTE_COLORS.light;
}

/**
 * Relative luminance, used by tests (and anything that needs to assert a token
 * really is a dark surface).
 */
export function luminance(color: string): number {
  const hex = color.trim();
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
  if (!match) return NaN;

  const value = match[1];
  const expand =
    value.length === 3
      ? value
          .split("")
          .map((char) => char + char)
          .join("")
      : value;

  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = parseInt(expand.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928
      ? channel / 12.92
      : Math.pow((channel + 0.055) / 1.055, 2.4);
  });

  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
