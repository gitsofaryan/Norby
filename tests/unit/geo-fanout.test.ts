import { describe, expect, it } from "vitest";
import {
  GEOHASH_PRECISION,
  LOCATION_FANOUT_RADIUS_KM,
  cellFor,
  coveringCells,
  geohashBounds,
  geohashEncode,
  isValidPosition,
} from "../../src/lib/geo-cells";
import {
  LocationIndex,
  hasPosition,
  shouldRelayLocation,
  type FanoutUser,
} from "../../src/server/location-fanout";

/** ~1 km in degrees. */
const KM = 1 / 111.32;

function user(
  id: string,
  lat: number,
  lng: number,
  extra: Partial<FanoutUser> = {},
): FanoutUser {
  return { user_id: id, lat, lng, radarRange: 50, ...extra };
}

describe("geohash cells", () => {
  it("matches the canonical example", () => {
    expect(geohashEncode(42.6, -5.6, 5)).toBe("ezs42");
  });

  it("decodes bounds that contain the encoded point", () => {
    const bounds = geohashBounds(geohashEncode(19.076, 72.8777));
    expect(bounds.latMin).toBeLessThanOrEqual(19.076);
    expect(bounds.latMax).toBeGreaterThan(19.076);
    expect(bounds.lngMin).toBeLessThanOrEqual(72.8777);
    expect(bounds.lngMax).toBeGreaterThan(72.8777);
  });

  it("keeps nearby points in the same cell and separates distant ones", () => {
    expect(cellFor(19.076, 72.8777)).toBe(cellFor(19.0765, 72.8781));
    expect(cellFor(19.076, 72.8777)).not.toBe(cellFor(19.5, 73.4));
  });

  it("only covers cells that can hold a point inside the radius", () => {
    const lat = 19.076;
    const lng = 72.8777;

    const near = cellFor(lat + 10 * KM, lng);
    const far = cellFor(lat + 200 * KM, lng);

    expect(coveringCells(lat, lng)).toContain(near);
    expect(coveringCells(lat, lng)).not.toContain(far);
  });

  it("covers the whole max radar range in every direction", () => {
    const lat = 19.076;
    const lng = 72.8777;
    const cells = coveringCells(lat, lng);
    const offsets = [
      [LOCATION_FANOUT_RADIUS_KM, 0],
      [-LOCATION_FANOUT_RADIUS_KM, 0],
      [0, LOCATION_FANOUT_RADIUS_KM],
      [0, -LOCATION_FANOUT_RADIUS_KM],
      [35, 35],
      [-35, -35],
    ];

    for (const [dLatKm, dLngKm] of offsets) {
      const cosLat = Math.cos((lat * Math.PI) / 180);
      const targetLat = lat + dLatKm * KM;
      const targetLng = lng + (dLngKm * KM) / cosLat;
      expect(cells).toContain(cellFor(targetLat, targetLng));
    }

    expect(GEOHASH_PRECISION).toBe(4);
    expect(LOCATION_FANOUT_RADIUS_KM).toBeGreaterThanOrEqual(50);
  });

  it("rejects positions the server cannot use", () => {
    expect(isValidPosition(19.076, 72.8777)).toBe(true);
    expect(isValidPosition(0, 0)).toBe(false);
    expect(isValidPosition(Number.NaN, 72.8)).toBe(false);
    expect(isValidPosition(undefined, 72.8)).toBe(false);
    expect(isValidPosition(91, 72.8)).toBe(false);
  });
});

describe("location fan-out scoping", () => {
  it("relays only inside the radius and only when allowed", () => {
    const sender = user("sender", 19.076, 72.8777);

    expect(shouldRelayLocation(sender, user("near", 19.08, 72.88))).toBe(true);
    expect(shouldRelayLocation(sender, user("10km", 19.076 + 10 * KM, 72.8777))).toBe(
      true,
    );
    expect(
      shouldRelayLocation(sender, user("60km", 19.076 + 60 * KM, 72.8777)),
    ).toBe(false);
    expect(shouldRelayLocation(sender, sender)).toBe(false);
    expect(
      shouldRelayLocation(
        user("ghost", 19.076, 72.8777, { isGhostMode: true }),
        user("near", 19.08, 72.88),
      ),
    ).toBe(false);
    expect(
      shouldRelayLocation(sender, user("nopos", 0, 0)),
    ).toBe(false);
    expect(
      shouldRelayLocation(
        sender,
        user("blocked", 19.08, 72.88, { blockedUsers: ["sender"] }),
      ),
    ).toBe(false);
    expect(
      shouldRelayLocation(
        user("blocker", 19.076, 72.8777, { blockedUsers: ["near"] }),
        user("near", 19.08, 72.88),
      ),
    ).toBe(false);
  });

  it("honours the recipient's own smaller radar range", () => {
    const sender = user("sender", 19.076, 72.8777);
    const smallRange = user("small", 19.076 + 20 * KM, 72.8777, { radarRange: 10 });
    const sameSpot = user("close", 19.076 + 5 * KM, 72.8777, { radarRange: 10 });

    expect(shouldRelayLocation(sender, smallRange)).toBe(false);
    expect(shouldRelayLocation(sender, sameSpot)).toBe(true);
  });

  it("falls back to the legacy broadcast when the sender has no position", () => {
    const noPosition = { user_id: "sender", lat: 0, lng: 0 };
    expect(hasPosition(noPosition)).toBe(false);
    expect(shouldRelayLocation(noPosition, user("near", 19.08, 72.88))).toBe(true);
  });
});

describe("LocationIndex", () => {
  it("buckets sockets by cell and returns only the neighbourhood", () => {
    const index = new LocationIndex<object>();
    const here = {};
    const fortyKm = {};
    const farAway = {};

    index.index(here, 19.076, 72.8777);
    index.index(fortyKm, 19.076 + 40 * KM, 72.8777);
    index.index(farAway, 19.076 + 220 * KM, 72.8777);

    const nearby = index.nearby(19.076, 72.8777);
    expect(nearby).not.toBeNull();
    expect(nearby!.has(here)).toBe(true);
    expect(nearby!.has(fortyKm)).toBe(true);
    expect(nearby!.has(farAway)).toBe(false);
  });

  it("re-buckets a socket when it moves and unindexes it when removed", () => {
    const index = new LocationIndex<object>();
    const socket = {};

    index.index(socket, 19.076, 72.8777);
    expect(index.nearby(19.076, 72.8777)!.has(socket)).toBe(true);

    index.index(socket, 28.6139, 77.209);
    expect(index.nearby(19.076, 72.8777)!.has(socket)).toBe(false);
    expect(index.nearby(28.6139, 77.209)!.has(socket)).toBe(true);
    expect(index.size).toBe(1);

    index.remove(socket);
    expect(index.size).toBe(0);
    expect(index.nearby(28.6139, 77.209)!.has(socket)).toBe(false);
  });

  it("returns null for an unpositioned sender so the relay can fall back", () => {
    const index = new LocationIndex<object>();
    index.index({}, 19.076, 72.8777);

    expect(index.nearby(0, 0)).toBeNull();
    expect(index.nearby(undefined, undefined)).toBeNull();
  });

  it("never indexes a socket without a usable position", () => {
    const index = new LocationIndex<object>();
    index.index({}, 0, 0);
    expect(index.size).toBe(0);
  });

  it("relays to exactly the nearby, allowed recipients", () => {
    const index = new LocationIndex<string>();
    const sender = user("sender", 19.076, 72.8777);
    const recipients: FanoutUser[] = [
      user("near1", 19.079, 72.879),
      user("near2", 19.072, 72.874),
      user("far1", 19.076 + 220 * KM, 72.8777),
      user("blocked", 19.079, 72.879, { blockedUsers: ["sender"] }),
    ];

    for (const recipient of recipients) {
      index.index(recipient.user_id, recipient.lat!, recipient.lng!);
    }

    const candidates = index.nearby(sender.lat, sender.lng)!;
    const delivered = recipients
      .filter((recipient) => candidates.has(recipient.user_id))
      .filter((recipient) => shouldRelayLocation(sender, recipient))
      .map((recipient) => recipient.user_id);

    expect(delivered.sort()).toEqual(["near1", "near2"]);
  });
});
