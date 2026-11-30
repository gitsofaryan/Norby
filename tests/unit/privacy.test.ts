import { describe, it, expect } from 'vitest';
import {
  clampRange,
  filterHotspotsForViewer,
  filterUsersForViewer,
  haversineKm,
  toPublicHotspot,
  toPublicUser,
  withinKm,
} from '../../src/server/privacy';

/** Roughly 1 degree of latitude at the equator, in km. */
const KM_PER_DEGREE = 111;

function user(
  id: string,
  lat: number,
  lng: number,
  extra: Record<string, unknown> = {},
) {
  return { user_id: id, lat, lng, ...extra };
}

describe('haversineKm', () => {
  it('measures a known distance', () => {
    const delhiMumbai = haversineKm(28.6139, 77.209, 19.076, 72.8777);
    expect(delhiMumbai).toBeGreaterThan(1130);
    expect(delhiMumbai).toBeLessThan(1170);
  });

  it('returns 0 for the same point and NaN for invalid input', () => {
    expect(haversineKm(10, 10, 10, 10)).toBe(0);
    expect(haversineKm(Number.NaN, 10, 10, 10)).toBeNaN();
  });
});

describe('withinKm', () => {
  it('does not drop points between 39km and the 50km maximum range', () => {
    // Regression: the old 0.35 degree prefilter returned 999999 km for
    // anything further than ~39km, so a 50km radar never showed 39-50km away.
    const lat2 = 38 / KM_PER_DEGREE; // 38 km north
    expect(withinKm(0, 0, lat2, 0, 50)).toBe(true);

    const lat45 = 45 / KM_PER_DEGREE;
    expect(withinKm(0, 0, lat45, 0, 50)).toBe(true);
  });

  it('excludes points beyond the requested range', () => {
    const lat60 = 60 / KM_PER_DEGREE;
    expect(withinKm(0, 0, lat60, 0, 50)).toBe(false);
    expect(withinKm(0, 0, 5, 5, 50)).toBe(false);
  });

  it('rejects invalid coordinates', () => {
    expect(withinKm(0, 0, Number.NaN, 0, 50)).toBe(false);
  });
});

describe('clampRange', () => {
  it('clamps to the supported 10-50 km window', () => {
    expect(clampRange(undefined)).toBe(15);
    expect(clampRange(1)).toBe(10);
    expect(clampRange(500)).toBe(50);
    expect(clampRange(Number.NaN)).toBe(15);
  });
});

describe('filterUsersForViewer', () => {
  const viewer = user('me', 0, 0, { radarRange: 15, blockedUsers: ['blocked-by-me'] });

  it('hides the viewer, ghost users, zero coordinates and out-of-range users', () => {
    const visible = filterUsersForViewer(
      [
        viewer,
        user('ghost', 0.001, 0.001, { isGhostMode: true }),
        user('nowhere', 0, 0),
        user('near', 0.01, 0.01),
        user('far', 1, 1),
      ],
      viewer,
    );
    expect(visible.map((u) => u.user_id)).toEqual(['near']);
  });

  it('hides blocked pairs in both directions', () => {
    const visible = filterUsersForViewer(
      [
        user('blocked-by-me', 0.001, 0.001),
        user('blocked-me', 0.001, 0.001, { blockedUsers: ['me'] }),
      ],
      viewer,
    );
    expect(visible).toHaveLength(0);
  });
});

describe('toPublicUser', () => {
  it('never leaks another user block list', () => {
    const projected = toPublicUser(user('other', 1, 1, { blockedUsers: ['me'] }));
    expect(projected).not.toHaveProperty('blockedUsers');
    expect(projected.user_id).toBe('other');
  });
});

function hotspot(
  hostId: string,
  requests: { user_id: string; status: 'pending' | 'accepted' | 'declined' }[],
  extra: Record<string, unknown> = {},
) {
  return {
    id: 'room_1',
    host_id: hostId,
    lat: 0.001,
    lng: 0.001,
    expires_at: Date.now() + 60_000,
    requests: requests.map((r) => ({
      user_id: r.user_id,
      username: r.user_id,
      avatar_url: `${r.user_id}.png`,
      status: r.status,
    })),
    messages: [{ id: 'msg_1', text: 'secret coordinate' }],
    ...extra,
  };
}

describe('filterHotspotsForViewer', () => {
  const viewer = user('me', 0, 0, { radarRange: 15 });

  it('hides expired and out-of-range hotspots', () => {
    const visible = filterHotspotsForViewer(
      [
        hotspot('host', [], { id: 'expired', expires_at: Date.now() - 1 }),
        hotspot('host', [], { id: 'far', lat: 2, lng: 2 }),
        hotspot('host', [], { id: 'near' }),
      ],
      viewer,
    );
    expect(visible.map((h) => h.id)).toEqual(['near']);
  });

  it('hides hotspots whose host blocked the viewer', () => {
    const visible = filterHotspotsForViewer([hotspot('host', [])], viewer, {
      hostBlockedUsers: new Map([['host', ['me']]]),
    });
    expect(visible).toHaveLength(0);
  });
});

describe('toPublicHotspot', () => {
  it('hides the chat log and the real roster from non-members', () => {
    const room = hotspot('host', [
      { user_id: 'host', status: 'accepted' },
      { user_id: 'guest-a', status: 'accepted' },
      { user_id: 'guest-b', status: 'pending' },
    ]);

    const publicRoom = toPublicHotspot(room, 'stranger');
    expect(publicRoom.messages).toEqual([]);
    // Guest count is preserved so the "N joined" label stays correct, but no
    // real user ids or handles are exposed.
    expect(publicRoom.requests).toHaveLength(2);
    expect(publicRoom.requests.every((r) => r.user_id === '')).toBe(true);
    expect(publicRoom.requests.every((r) => r.username === '')).toBe(true);
  });

  it('keeps the viewer own request so pending state still renders', () => {
    const room = hotspot('host', [
      { user_id: 'host', status: 'accepted' },
      { user_id: 'me', status: 'pending' },
    ]);
    const publicRoom = toPublicHotspot(room, 'me');
    expect(publicRoom.requests).toContainEqual(
      expect.objectContaining({ user_id: 'me', status: 'pending' }),
    );
  });

  it('returns the full room to the host and to accepted members', () => {
    const room = hotspot('host', [
      { user_id: 'host', status: 'accepted' },
      { user_id: 'guest', status: 'accepted' },
    ]);
    expect(toPublicHotspot(room, 'host')).toBe(room);
    expect(toPublicHotspot(room, 'guest')).toBe(room);
    expect(toPublicHotspot(room, 'guest').messages).toHaveLength(1);
  });
});
