import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ROUTE_TIMEOUT_MS,
  fetchOSRMRoute,
  formatDistance,
  formatDuration,
} from '../../src/lib/routing';

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'Bad Gateway',
    json: async () => body,
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchOSRMRoute', () => {
  const validRoute = {
    routes: [
      {
        distance: 1380,
        duration: 300,
        geometry: {
          coordinates: [
            [72.8777, 19.076], // [lng, lat] from OSRM
            [72.8787, 19.077],
          ],
        },
      },
    ],
  };

  it('swaps OSRM [lng, lat] into Leaflet [lat, lng]', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(validRoute));
    vi.stubGlobal('fetch', fetchMock);

    const route = await fetchOSRMRoute(19.076, 72.8777, 19.077, 72.8787);

    expect(route.coordinates[0]).toEqual([19.076, 72.8777]);
    expect(route.distanceMeters).toBe(1380);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('recalculates walking duration from the real walking speed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(validRoute)));

    const route = await fetchOSRMRoute(19.076, 72.8777, 19.077, 72.8787, 'foot');

    expect(route.durationSeconds).toBeCloseTo(1380 / 1.38, 5);
  });

  it('rejects a stalled routing server instead of hanging forever', async () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout));

    await expect(
      fetchOSRMRoute(19.076, 72.8777, 19.077, 72.8787),
    ).rejects.toThrow(/OSRM request failed/);
    expect(ROUTE_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('throws on an HTTP error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({}, false, 502)),
    );

    await expect(
      fetchOSRMRoute(19.076, 72.8777, 19.077, 72.8787),
    ).rejects.toThrow('OSRM API error: 502 Bad Gateway');
  });

  it('throws when no route is returned', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ routes: [] })));

    await expect(
      fetchOSRMRoute(19.076, 72.8777, 19.077, 72.8787),
    ).rejects.toThrow('No route found');
  });

  it('throws when the distance is missing or invalid', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          routes: [
            {
              distance: 'far',
              duration: 10,
              geometry: { coordinates: [[72.8777, 19.076]] },
            },
          ],
        }),
      ),
    );

    await expect(
      fetchOSRMRoute(19.076, 72.8777, 19.077, 72.8787),
    ).rejects.toThrow('invalid route distance');
  });
});

describe('formatDistance', () => {
  it('displays m vs km correctly', () => {
    expect(formatDistance(500)).toBe('500 m');
    expect(formatDistance(999)).toBe('999 m');
    expect(formatDistance(1000)).toBe('1.0 km');
    expect(formatDistance(1500)).toBe('1.5 km');
    expect(formatDistance(12345)).toBe('12.3 km');
  });

  it('does not print NaN', () => {
    expect(formatDistance(Number.NaN)).toBe('—');
    expect(formatDistance(-1)).toBe('—');
  });
});

describe('formatDuration', () => {
  it('displays min vs hr correctly', () => {
    expect(formatDuration(30)).toBe('1 min'); // 30s rounds up to 1 min
    expect(formatDuration(120)).toBe('2 min');
    expect(formatDuration(3540)).toBe('59 min');
    expect(formatDuration(3600)).toBe('1 hr 0 min');
    expect(formatDuration(5400)).toBe('1 hr 30 min');
  });

  it('does not print NaN', () => {
    expect(formatDuration(Number.NaN)).toBe('—');
  });
});
