import { describe, expect, it } from "vitest";
import {
  ACTIVITY_CATEGORIES,
  MAP_FILTERS,
  matchesMapFilterText,
} from "../../src/lib/mapFilters";

describe("map filters", () => {
  it("exposes one universal filter per activity, plus All", () => {
    expect(MAP_FILTERS.map((filter) => filter.key)).toEqual([
      "all",
      "coffee",
      "food",
      "drinks",
      "movie",
      "study",
      "games",
      "music",
      "sports",
      "walk",
      "dating",
      "chill",
      "other",
    ]);
    expect(MAP_FILTERS).toHaveLength(ACTIVITY_CATEGORIES.length + 1);
  });

  it("keeps labels readable and emoji-prefixed for the chip bar", () => {
    const movie = MAP_FILTERS.find((filter) => filter.key === "movie");
    expect(movie?.label).toMatch(/movies/i);
    expect(movie?.label).toMatch(/🎬/);
  });

  it("matches everyday plans against titles and tags", () => {
    expect(matchesMapFilterText("Movie night at the cinema", "movie")).toBe(true);
    expect(matchesMapFilterText("Study session at the library", "study")).toBe(true);
    expect(matchesMapFilterText("Pickup football at the park", "sports")).toBe(true);
    expect(matchesMapFilterText("casual lunch", "games")).toBe(false);
    expect(matchesMapFilterText("coffee then a walk", "coffee")).toBe(true);
  });

  it("does not match developer-only terms that were removed", () => {
    expect(matchesMapFilterText("Ethereum builders meetup", "coffee")).toBe(false);
    expect(matchesMapFilterText("hackathon teammates", "study")).toBe(false);
  });

  it("restores the unfiltered view with All", () => {
    expect(matchesMapFilterText("anything", "all")).toBe(true);
  });
});
