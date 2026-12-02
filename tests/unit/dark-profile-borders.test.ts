import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The signed-in Profile hero used `border-4 border-white` for the avatar ring.
 * Dark mode remapped every zinc/white *surface* and *text* token but not the
 * white *border* utilities, so a bright white ring (and any other white
 * hairline) kept glowing on the dark card.
 *
 * There is no Tailwind pipeline inside vitest, so this guards the two halves
 * that make the bug impossible: every pure-white border utility used by the
 * Profile page must have an explicit `.dark` remap in globals.css, and that
 * remap must not resolve to white.
 */

const root = resolve(__dirname, "../..");
const profile = readFileSync(resolve(root, "src/app/profile/page.tsx"), "utf8");
const globals = readFileSync(resolve(root, "src/app/globals.css"), "utf8");

const WHITE_BORDER_UTILITY =
  /\bborder-(white(?:\/\d+)?|\[#(?:fff|ffffff|FFFFFF)\]|\[white\])\b/g;

/** Escape a Tailwind class for the selector written in globals.css. */
function selectorFor(utility: string) {
  return `.dark :where(.${utility.replace("/", "\\/")})`;
}

describe("dark-mode profile borders", () => {
  it("uses at least one white border utility in the Profile section", () => {
    // Guards against the assertions below silently passing because the regex
    // stopped matching after a refactor.
    const used = new Set(profile.match(WHITE_BORDER_UTILITY) ?? []);
    expect(used.size).toBeGreaterThan(0);
  });

  it("remaps every pure-white border utility used by the Profile section", () => {
    const used = new Set(profile.match(WHITE_BORDER_UTILITY) ?? []);
    const unmapped = [...used].filter(
      (utility) => !globals.includes(selectorFor(utility)),
    );
    expect(unmapped).toEqual([]);
  });

  it("never maps a white border back to white in dark mode", () => {
    const used = new Set(profile.match(WHITE_BORDER_UTILITY) ?? []);
    for (const utility of used) {
      const start = globals.indexOf(selectorFor(utility));
      expect(start).toBeGreaterThanOrEqual(0);
      const brace = globals.indexOf("{", start);
      const declaration = globals.slice(brace + 1, globals.indexOf("}", brace));
      // Must be a token or a translucent white, never #fff / white / rgb(255 255 255).
      expect(declaration).not.toMatch(/#fff\b|#ffffff\b|\bwhite\b/i);
      expect(declaration).toMatch(/var\(--border\)|rgb\(255 255 255 \/ 0\.\d+\)/);
    }
  });

  it("keeps card borders on the dark border tokens", () => {
    expect(globals).toContain(
      ".dark :where(.border-zinc-200) { border-color: var(--border); }",
    );
    expect(globals).toContain(
      ".dark :where(.border-zinc-100) { border-color: var(--border-soft); }",
    );
  });
});
