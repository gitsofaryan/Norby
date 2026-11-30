import { describe, expect, it } from "vitest";
import { buildBeePrompt } from "../../src/lib/beePrompt";

describe("Bee prompt", () => {
  it("describes a neighbourhood app and public meetup directions", () => {
    const prompt = buildBeePrompt({
      userText: "Find me a coffee meetup and route",
      location: { lat: 19.076, lng: 72.8777 },
      hotspots: [
        {
          title: "Coffee and chess",
          category: "coffee",
          lat: 19.08,
          lng: 72.88,
        },
      ],
      users: [],
    });

    expect(prompt).toContain("neighbourhood app");
    expect(prompt).toContain("Coffee and chess");
    expect(prompt).toContain("openstreetmap.org/directions");
  });

  it("does not expose individual user coordinates", () => {
    const prompt = buildBeePrompt({
      userText: "Who is around?",
      location: { lat: 19.076, lng: 72.8777 },
      hotspots: [],
      users: [{ username: "builder", projectDescription: "Wallet tooling" }],
    });

    expect(prompt).toContain("builder");
    expect(prompt).not.toContain("builder coordinates");
    expect(prompt).toContain("Do not reveal individual user coordinates");
  });
});
